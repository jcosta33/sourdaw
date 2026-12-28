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

use std::ffi::{OsStr, OsString};
use std::fmt;
use std::io;
use std::path::{Component, Path, PathBuf};

/// Platform identity of an opened directory (`dev` + `ino` on unix,
/// volume serial + file index on Windows), used to verify a directory
/// opened later is still the one that was authorized.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct DirectoryIdentity {
    device: u64,
    file: u64,
}

/// Platform identity of a directory entry (`dev` + `ino` on unix,
/// volume serial + file index on Windows), read without following links.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct EntryIdentity {
    device: u64,
    file: u64,
}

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
    /// was made: a component above it resolved somewhere else, or another
    /// directory now sits at that path.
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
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

pub use platform::Entries;

impl PinnedDirectory {
    /// The path the directory was reached by, for naming what is under it.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Open `path` without following any link, requiring the opened directory
    /// to carry `expected` as its platform identity.
    pub fn open_with_identity(
        path: &Path,
        expected: DirectoryIdentity,
    ) -> Result<Self, PinRefusal> {
        let directory = Self::open(path)?;
        let actual = directory.identity().map_err(PinRefusal::Io)?;
        if actual != expected {
            return Err(PinRefusal::Moved);
        }
        Ok(directory)
    }

    /// Verify that `name` under this directory is still an entry of kind
    /// `expected_kind` with platform identity `expected_identity`, without
    /// following links.
    pub fn verify_entry(
        &self,
        name: &OsStr,
        expected_kind: EntryKind,
        expected_identity: EntryIdentity,
    ) -> Result<(), PinRefusal> {
        let (actual_kind, actual_identity) = self.inspect_entry(name)?;
        if actual_kind == EntryKind::Link {
            return Err(PinRefusal::Link);
        }
        if actual_kind != expected_kind {
            return Err(if expected_kind == EntryKind::Directory {
                PinRefusal::NotADirectory
            } else {
                PinRefusal::Moved
            });
        }
        if actual_identity != expected_identity {
            return Err(PinRefusal::Moved);
        }
        Ok(())
    }

    /// Walk `relative` component by component from this directory without
    /// following any link, verifying every intermediate component is a
    /// non-link directory and the final component is not a link.
    pub fn verify_relative_non_link_path(&self, relative: &Path) -> Result<(), PinRefusal> {
        let mut components = relative.components().peekable();
        if components.peek().is_none() {
            return Err(PinRefusal::NotCanonical);
        }
        let mut owned_current: Option<PinnedDirectory> = None;
        while let Some(component) = components.next() {
            let Component::Normal(name) = component else {
                return Err(PinRefusal::NotCanonical);
            };
            let current = owned_current.as_ref().unwrap_or(self);
            if components.peek().is_some() {
                owned_current = Some(current.open_child_named(name)?);
            } else {
                let (kind, _) = current.inspect_entry(name)?;
                if kind == EntryKind::Link {
                    return Err(PinRefusal::Link);
                }
            }
        }
        Ok(())
    }

    /// Verify `relative` with [`Self::verify_relative_non_link_path`], treating
    /// an absent intermediate directory or absent final entry (`NotFound`) as
    /// `Ok(())` while refusing links, non-canonical paths, non-directory
    /// intermediates, and I/O errors.
    pub fn verify_optional_relative_non_link_path(
        &self,
        relative: &Path,
    ) -> Result<(), PinRefusal> {
        match self.verify_relative_non_link_path(relative) {
            Ok(()) | Err(PinRefusal::NotFound) => Ok(()),
            Err(refusal) => Err(refusal),
        }
    }
}

fn single_normal_component(name: &OsStr) -> Result<(), PinRefusal> {
    if name.is_empty() {
        return Err(PinRefusal::NotCanonical);
    }
    let bytes = name.as_encoded_bytes();
    if bytes.contains(&b'/') || bytes.contains(&b'\\') {
        return Err(PinRefusal::NotCanonical);
    }
    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(component)), None) if component == name => Ok(()),
        _ => Err(PinRefusal::NotCanonical),
    }
}

#[cfg(unix)]
mod platform {
    use super::{
        single_normal_component, DirectoryIdentity, EntryIdentity, EntryKind, PinRefusal,
        PinnedDirectory, PinnedEntry,
    };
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

        /// Platform identity (`dev` + `ino`) of this open directory handle.
        pub fn identity(&self) -> io::Result<DirectoryIdentity> {
            // SAFETY: an all-zero `stat` is a valid value for `fstat` to fill.
            let mut status: libc::stat = unsafe { std::mem::zeroed() };
            // SAFETY: `self.handle` is an open descriptor owned here and `status`
            // is a writable `stat`.
            let result = unsafe { libc::fstat(self.handle.as_raw_fd(), &mut status) };
            if result != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(DirectoryIdentity {
                device: status.st_dev as u64,
                file: status.st_ino as u64,
            })
        }

        /// Every entry except `.` and `..`, read from the open directory one at
        /// a time.
        pub fn entries(&self) -> io::Result<Entries<'_>> {
            Ok(Entries {
                directory: &self.handle,
                stream: DirectoryStream::open(&self.handle)?,
            })
        }

        /// Open a directory entry relative to this directory, refusing a link.
        pub fn open_child(&self, entry: &PinnedEntry) -> Result<Self, PinRefusal> {
            self.open_child_named(&entry.name)
        }

        /// Open a named child directory relative to this directory, refusing a link.
        pub fn open_child_named(&self, name: &OsStr) -> Result<Self, PinRefusal> {
            single_normal_component(name)?;
            Ok(Self {
                path: self.path.join(name),
                handle: open_directory_at(&self.handle, name)?,
            })
        }

        /// Inspect a named entry relative to this directory without following links.
        pub fn inspect_entry(
            &self,
            name: &OsStr,
        ) -> Result<(EntryKind, EntryIdentity), PinRefusal> {
            single_normal_component(name)?;
            let name = c_name(name).map_err(PinRefusal::Io)?;
            // SAFETY: an all-zero `stat` is a valid value for `fstatat` to fill.
            let mut status: libc::stat = unsafe { std::mem::zeroed() };
            // SAFETY: `self.handle` is open, `name` is NUL-terminated and
            // `status` is a writable `stat`.
            let result = unsafe {
                libc::fstatat(
                    self.handle.as_raw_fd(),
                    name.as_ptr(),
                    &mut status,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            };
            if result != 0 {
                let error = io::Error::last_os_error();
                return Err(match error.raw_os_error() {
                    Some(libc::ENOENT) => PinRefusal::NotFound,
                    _ => PinRefusal::Io(error),
                });
            }
            let kind = match status.st_mode & libc::S_IFMT {
                libc::S_IFLNK => EntryKind::Link,
                libc::S_IFDIR => EntryKind::Directory,
                _ => EntryKind::Other,
            };
            let identity = EntryIdentity {
                device: status.st_dev as u64,
                file: status.st_ino as u64,
            };
            Ok((kind, identity))
        }
    }

    /// A pinned directory's entries, read as they are asked for.
    pub struct Entries<'a> {
        directory: &'a OwnedFd,
        stream: DirectoryStream,
    }

    impl Iterator for Entries<'_> {
        type Item = io::Result<PinnedEntry>;

        fn next(&mut self) -> Option<Self::Item> {
            loop {
                let name = match self.stream.next_name() {
                    Ok(Some(name)) => name,
                    Ok(None) => return None,
                    Err(error) => return Some(Err(error)),
                };
                if name.as_bytes() == b"." || name.as_bytes() == b".." {
                    continue;
                }
                return Some(Ok(PinnedEntry {
                    kind: entry_kind_at(self.directory, &name),
                    name: OsStr::from_bytes(name.as_bytes()).to_os_string(),
                }));
            }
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
            // SAFETY: a non-null `readdir` result points at a live entry, and
            // the field's address is taken without a reference, which could
            // span past an entry shorter than the declared `dirent`.
            let name = unsafe { std::ptr::addr_of!((*entry).d_name) }.cast::<libc::c_char>();
            // SAFETY: `d_name` is NUL-terminated within the entry and valid
            // until the next `readdir` on this stream.
            let name = unsafe { CStr::from_ptr(name) };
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
    use super::{
        single_normal_component, DirectoryIdentity, EntryIdentity, EntryKind, PinRefusal,
        PinnedDirectory, PinnedEntry,
    };
    use std::collections::VecDeque;
    use std::ffi::{c_void, OsStr, OsString};
    use std::fs::{File, OpenOptions};
    use std::io;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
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
    const FILE_FULL_DIRECTORY_INFO: i32 = 14;
    const FILE_FULL_DIRECTORY_RESTART_INFO: i32 = 15;
    const FILE_ATTRIBUTE_TAG_INFO: i32 = 9;
    const ERROR_DIRECTORY: i32 = 267;
    const VOLUME_NAME_DOS: u32 = 0;
    const ERROR_NO_MORE_FILES: i32 = 18;
    const LISTING_BUFFER_WORDS: usize = 8 * 1024;
    // `NtCreateFile` arguments for opening an existing directory, relative
    // to its parent's handle, without following it if it is a link.
    const OBJ_CASE_INSENSITIVE: u32 = 0x40;
    const FILE_OPEN: u32 = 0x1;
    const FILE_DIRECTORY_FILE: u32 = 0x1;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x20;
    const FILE_OPEN_FOR_BACKUP_INTENT: u32 = 0x4000;
    const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

    // Byte offsets of the `FILE_FULL_DIR_INFO` fields the walk reads from each
    // record of a by-handle directory listing.
    const NEXT_ENTRY_OFFSET_AT: usize = 0;
    const FILE_ATTRIBUTES_AT: usize = 56;
    const FILE_NAME_LENGTH_AT: usize = 60;
    /// `EaSize`, which holds the reparse tag for a reparse point.
    const EA_SIZE_AT: usize = 64;
    const FILE_NAME_AT: usize = 68;

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    #[repr(C)]
    struct ObjectAttributes {
        length: u32,
        root_directory: RawHandle,
        object_name: *const UnicodeString,
        attributes: u32,
        security_descriptor: *const c_void,
        security_quality_of_service: *const c_void,
    }

    #[repr(C)]
    struct IoStatusBlock {
        status: usize,
        information: usize,
    }

    #[repr(C)]
    #[derive(Default)]
    #[allow(dead_code)]
    struct FileTime {
        low_date_time: u32,
        high_date_time: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    #[allow(dead_code)]
    struct ByHandleFileInformation {
        file_attributes: u32,
        creation_time: FileTime,
        last_access_time: FileTime,
        last_write_time: FileTime,
        volume_serial_number: u32,
        file_size_high: u32,
        file_size_low: u32,
        number_of_links: u32,
        file_index_high: u32,
        file_index_low: u32,
    }

    const _: () = assert!(std::mem::size_of::<ByHandleFileInformation>() == 52);
    const _: () = assert!(std::mem::align_of::<ByHandleFileInformation>() == 4);

    #[repr(C)]
    #[derive(Default)]
    struct FileAttributeTagInfo {
        file_attributes: u32,
        reparse_tag: u32,
    }

    const _: () = assert!(std::mem::size_of::<FileAttributeTagInfo>() == 8);
    const _: () = assert!(std::mem::align_of::<FileAttributeTagInfo>() == 4);

    // The calls the standard library does not expose. Declared here rather
    // than through the `windows` bindings, which this crate does not depend on.
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(
            file: RawHandle,
            file_information: *mut ByHandleFileInformation,
        ) -> i32;
        fn GetFileInformationByHandleEx(
            file: RawHandle,
            information_class: i32,
            information: *mut c_void,
            buffer_size: u32,
        ) -> i32;
        fn GetFinalPathNameByHandleW(
            file: RawHandle,
            path: *mut u16,
            path_length: u32,
            flags: u32,
        ) -> u32;
    }

    // Win32 has no open relative to a directory handle; the native call does,
    // on every filesystem, as `openat` does on unix.
    #[link(name = "ntdll")]
    extern "system" {
        fn NtCreateFile(
            file: *mut RawHandle,
            desired_access: u32,
            object_attributes: *const ObjectAttributes,
            io_status: *mut IoStatusBlock,
            allocation_size: *const i64,
            file_attributes: u32,
            share_access: u32,
            create_disposition: u32,
            create_options: u32,
            ea_buffer: *const c_void,
            ea_length: u32,
        ) -> i32;
        fn RtlNtStatusToDosError(status: i32) -> u32;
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

        /// Platform identity (volume serial + file index) of this open
        /// directory handle.
        pub fn identity(&self) -> io::Result<DirectoryIdentity> {
            let mut info = ByHandleFileInformation::default();
            // SAFETY: `self.handle` is an open handle owned here and `info` is
            // a live, writable `ByHandleFileInformation`.
            let ok = unsafe { GetFileInformationByHandle(self.handle.as_raw_handle(), &mut info) };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(DirectoryIdentity {
                device: u64::from(info.volume_serial_number),
                file: (u64::from(info.file_index_high) << 32) | u64::from(info.file_index_low),
            })
        }

        /// Every entry except `.` and `..`, read from the open handle one
        /// listing buffer at a time.
        pub fn entries(&self) -> io::Result<Entries<'_>> {
            Ok(Entries {
                directory: &self.handle,
                buffer: vec![0u64; LISTING_BUFFER_WORDS],
                pending: VecDeque::new(),
                class: FILE_FULL_DIRECTORY_RESTART_INFO,
                finished: false,
            })
        }

        /// Open a listed entry relative to this directory's handle, so no
        /// path above it is resolved again; a link is refused, not followed.
        pub fn open_child(&self, entry: &PinnedEntry) -> Result<Self, PinRefusal> {
            self.open_child_named(&entry.name)
        }

        /// Open a named child directory relative to this directory's handle, so
        /// no path above it is resolved again; a link is refused, not followed.
        pub fn open_child_named(&self, name: &OsStr) -> Result<Self, PinRefusal> {
            single_normal_component(name)?;
            let file = match open_relative(&self.handle, name) {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return Err(PinRefusal::NotFound);
                }
                Err(error) if error.raw_os_error() == Some(ERROR_DIRECTORY) => {
                    return match self.inspect_entry(name) {
                        Ok((EntryKind::Link, _)) => Err(PinRefusal::Link),
                        _ => Err(PinRefusal::NotADirectory),
                    };
                }
                Err(error) => return Err(PinRefusal::Io(error)),
            };
            check_is_plain_directory(&file)?;
            Ok(Self {
                path: self.path.join(name),
                handle: OwnedHandle::from(file),
            })
        }

        /// Inspect a named entry relative to this directory without following links.
        pub fn inspect_entry(
            &self,
            name: &OsStr,
        ) -> Result<(EntryKind, EntryIdentity), PinRefusal> {
            single_normal_component(name)?;
            let file = open_relative_with_options(
                &self.handle,
                name,
                FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                FILE_SYNCHRONOUS_IO_NONALERT
                    | FILE_OPEN_FOR_BACKUP_INTENT
                    | FILE_OPEN_REPARSE_POINT,
            )
            .map_err(|error| match error.kind() {
                io::ErrorKind::NotFound => PinRefusal::NotFound,
                _ => PinRefusal::Io(error),
            })?;

            let kind = file_entry_kind(&file)?;

            let mut info = ByHandleFileInformation::default();
            // SAFETY: `file` is an open handle owned here and `info` is a live,
            // writable `ByHandleFileInformation`.
            let info_ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
            if info_ok == 0 {
                return Err(PinRefusal::Io(io::Error::last_os_error()));
            }
            let identity = EntryIdentity {
                device: u64::from(info.volume_serial_number),
                file: (u64::from(info.file_index_high) << 32) | u64::from(info.file_index_low),
            };
            Ok((kind, identity))
        }
    }

    /// A pinned directory's entries, read a listing buffer at a time as they
    /// are asked for.
    pub struct Entries<'a> {
        directory: &'a OwnedHandle,
        buffer: Vec<u64>,
        pending: VecDeque<PinnedEntry>,
        class: i32,
        finished: bool,
    }

    impl Entries<'_> {
        /// Read the next buffer of records into `pending`; `false` once the
        /// listing has ended.
        fn fill(&mut self) -> io::Result<bool> {
            let buffer_bytes = u32::try_from(std::mem::size_of_val(self.buffer.as_slice()))
                .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
            // SAFETY: the handle is open for listing and the buffer is
            // writable for `buffer_bytes`, 8-byte aligned as records are.
            let listed = unsafe {
                GetFileInformationByHandleEx(
                    self.directory.as_raw_handle(),
                    self.class,
                    self.buffer.as_mut_ptr().cast(),
                    buffer_bytes,
                )
            };
            if listed == 0 {
                let error = io::Error::last_os_error();
                if error.raw_os_error() == Some(ERROR_NO_MORE_FILES) {
                    return Ok(false);
                }
                return Err(error);
            }
            self.class = FILE_FULL_DIRECTORY_INFO;
            read_records(&self.buffer, &mut self.pending)?;
            Ok(true)
        }
    }

    impl Iterator for Entries<'_> {
        type Item = io::Result<PinnedEntry>;

        fn next(&mut self) -> Option<Self::Item> {
            loop {
                if let Some(entry) = self.pending.pop_front() {
                    return Some(Ok(entry));
                }
                if self.finished {
                    return None;
                }
                match self.fill() {
                    Ok(true) => {}
                    Ok(false) => {
                        self.finished = true;
                        return None;
                    }
                    Err(error) => {
                        self.finished = true;
                        return Some(Err(error));
                    }
                }
            }
        }
    }

    fn open_relative(parent: &OwnedHandle, name: &OsStr) -> io::Result<File> {
        open_relative_with_options(
            parent,
            name,
            DIRECTORY_ACCESS,
            FILE_DIRECTORY_FILE
                | FILE_SYNCHRONOUS_IO_NONALERT
                | FILE_OPEN_FOR_BACKUP_INTENT
                | FILE_OPEN_REPARSE_POINT,
        )
    }

    fn open_relative_with_options(
        parent: &OwnedHandle,
        name: &OsStr,
        desired_access: u32,
        create_options: u32,
    ) -> io::Result<File> {
        if name.is_empty() {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let name: Vec<u16> = name.encode_wide().collect();
        let name_bytes = u16::try_from(name.len() * 2)
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        let object_name = UnicodeString {
            length: name_bytes,
            maximum_length: name_bytes,
            buffer: name.as_ptr(),
        };
        let attributes = ObjectAttributes {
            length: std::mem::size_of::<ObjectAttributes>() as u32,
            root_directory: parent.as_raw_handle(),
            object_name: &object_name,
            attributes: OBJ_CASE_INSENSITIVE,
            security_descriptor: std::ptr::null(),
            security_quality_of_service: std::ptr::null(),
        };
        let mut io_status = IoStatusBlock {
            status: 0,
            information: 0,
        };
        let mut handle: RawHandle = std::ptr::null_mut();
        // SAFETY: every pointer is to a live local for the call's duration,
        // the root handle is open, and the name holds no terminator because
        // `UnicodeString` carries its length.
        let status = unsafe {
            NtCreateFile(
                &mut handle,
                desired_access,
                &attributes,
                &mut io_status,
                std::ptr::null(),
                0,
                FILE_SHARE_ALL,
                FILE_OPEN,
                create_options,
                std::ptr::null(),
                0,
            )
        };
        if status < 0 {
            // SAFETY: a pure status-code translation.
            let code = unsafe { RtlNtStatusToDosError(status) };
            return Err(io::Error::from_raw_os_error(code as i32));
        }
        // SAFETY: the call succeeded, so `handle` is open and owned here.
        Ok(File::from(unsafe { OwnedHandle::from_raw_handle(handle) }))
    }

    fn file_entry_kind(file: &File) -> Result<EntryKind, PinRefusal> {
        let mut tag_info = FileAttributeTagInfo::default();
        // SAFETY: `file` is an open handle owned here and `tag_info` is a live,
        // writable `FileAttributeTagInfo`.
        let tag_ok = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FILE_ATTRIBUTE_TAG_INFO,
                (&mut tag_info as *mut FileAttributeTagInfo).cast(),
                std::mem::size_of::<FileAttributeTagInfo>() as u32,
            )
        };
        if tag_ok == 0 {
            return Err(PinRefusal::Io(io::Error::last_os_error()));
        }

        let metadata = file.metadata().map_err(PinRefusal::Io)?;
        Ok(
            if metadata.file_type().is_symlink()
                || (tag_info.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                    && tag_info.reparse_tag & NAME_SURROGATE_BIT != 0)
            {
                EntryKind::Link
            } else if tag_info.file_attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
                EntryKind::Directory
            } else {
                EntryKind::Other
            },
        )
    }

    fn check_is_plain_directory(file: &File) -> Result<(), PinRefusal> {
        match file_entry_kind(file)? {
            EntryKind::Directory => Ok(()),
            EntryKind::Link => Err(PinRefusal::Link),
            EntryKind::Other => Err(PinRefusal::NotADirectory),
        }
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
    fn read_records(buffer: &[u64], entries: &mut VecDeque<PinnedEntry>) -> io::Result<()> {
        let bytes: Vec<u8> = buffer.iter().flat_map(|word| word.to_ne_bytes()).collect();
        let mut offset = 0usize;
        loop {
            let record = bytes.get(offset..).ok_or_else(malformed_listing)?;
            let next_entry_offset = u32_at(record, NEXT_ENTRY_OFFSET_AT)? as usize;
            let attributes = u32_at(record, FILE_ATTRIBUTES_AT)?;
            let reparse_tag = u32_at(record, EA_SIZE_AT)?;
            let name_length = u32_at(record, FILE_NAME_LENGTH_AT)? as usize;
            let name_units: Vec<u16> = record
                .get(FILE_NAME_AT..FILE_NAME_AT + name_length)
                .ok_or_else(malformed_listing)?
                .as_chunks::<2>()
                .0
                .iter()
                .map(|unit| u16::from_ne_bytes(*unit))
                .collect();
            let name = OsString::from_wide(&name_units);
            if name != "." && name != ".." {
                entries.push_back(PinnedEntry {
                    name,
                    kind: Ok(record_kind(attributes, reparse_tag)),
                });
            }
            if next_entry_offset == 0 {
                return Ok(());
            }
            offset += next_entry_offset;
        }
    }

    /// The native-endian `u32` at `at` in a record, refusing one that would
    /// run past the buffer.
    fn u32_at(record: &[u8], at: usize) -> io::Result<u32> {
        let field = record
            .get(at..)
            .and_then(<[u8]>::first_chunk::<4>)
            .ok_or_else(malformed_listing)?;
        Ok(u32::from_ne_bytes(*field))
    }

    fn record_kind(attributes: u32, reparse_tag: u32) -> EntryKind {
        if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 && reparse_tag & NAME_SURROGATE_BIT != 0 {
            return EntryKind::Link;
        }
        if attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_temp_root(test_name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock should be after unix epoch")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "sourdaw-pinned-directory-{test_name}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).expect("temp root created");
        std::fs::canonicalize(&path).expect("temp root canonicalized")
    }

    #[test]
    fn open_with_identity_succeeds_for_the_same_directory() {
        let temp = unique_temp_root("same-dir");
        let root = temp.join("root");
        std::fs::create_dir(&root).expect("root created");
        let dir = PinnedDirectory::open(&root).expect("root opens");
        let expected = dir.identity().expect("identity reads");
        drop(dir);

        let reopened = PinnedDirectory::open_with_identity(&root, expected);
        let is_same = reopened
            .as_ref()
            .is_ok_and(|opened| opened.identity().ok() == Some(expected));
        let _ = std::fs::remove_dir_all(&temp);

        assert!(is_same, "{reopened:?}");
    }

    #[test]
    fn open_with_identity_refuses_a_different_real_directory_renamed_into_place() {
        let temp = unique_temp_root("replaced-dir");
        let root = temp.join("root");
        let replacement = temp.join("replacement");
        std::fs::create_dir(&root).expect("root created");
        std::fs::create_dir(&replacement).expect("replacement created");

        let dir = PinnedDirectory::open(&root).expect("root opens");
        let expected = dir.identity().expect("identity reads");
        drop(dir);

        std::fs::rename(&root, temp.join("moved")).expect("root moved aside");
        std::fs::rename(&replacement, &root).expect("replacement moved into place");

        let reopened = PinnedDirectory::open_with_identity(&root, expected);
        let _ = std::fs::remove_dir_all(&temp);

        assert!(matches!(reopened, Err(PinRefusal::Moved)), "{reopened:?}");
    }

    #[test]
    fn inspect_and_verify_entry_distinguish_match_replacement_wrong_kind_missing_and_link() {
        let temp = unique_temp_root("verify-entry");
        let root = temp.join("root");
        let outside = temp.join("outside");
        std::fs::create_dir(&root).expect("root created");
        std::fs::create_dir(&outside).expect("outside created");
        std::fs::write(root.join("plugin.clap"), b"v1").expect("plugin written");
        std::fs::create_dir(root.join("bundle.clap")).expect("bundle dir created");
        std::fs::write(outside.join("replacement.clap"), b"v2").expect("replacement written");

        let dir = PinnedDirectory::open(&root).expect("root opens");
        let (file_kind, file_id) = dir
            .inspect_entry(std::ffi::OsStr::new("plugin.clap"))
            .expect("file inspects");
        assert_eq!(file_kind, EntryKind::Other);
        let (dir_kind, dir_id) = dir
            .inspect_entry(std::ffi::OsStr::new("bundle.clap"))
            .expect("bundle inspects");
        assert_eq!(dir_kind, EntryKind::Directory);

        assert!(dir
            .verify_entry(std::ffi::OsStr::new("plugin.clap"), file_kind, file_id)
            .is_ok());
        assert!(matches!(
            dir.verify_entry(
                std::ffi::OsStr::new("plugin.clap"),
                EntryKind::Directory,
                file_id
            ),
            Err(PinRefusal::NotADirectory)
        ));
        assert!(matches!(
            dir.verify_entry(
                std::ffi::OsStr::new("bundle.clap"),
                EntryKind::Other,
                dir_id
            ),
            Err(PinRefusal::Moved)
        ));
        assert!(matches!(
            dir.verify_entry(
                std::ffi::OsStr::new("missing.clap"),
                EntryKind::Other,
                file_id
            ),
            Err(PinRefusal::NotFound)
        ));

        std::fs::rename(outside.join("replacement.clap"), root.join("plugin.clap"))
            .expect("replacement renamed");
        assert!(matches!(
            dir.verify_entry(std::ffi::OsStr::new("plugin.clap"), file_kind, file_id),
            Err(PinRefusal::Moved)
        ));

        #[cfg(unix)]
        {
            std::fs::remove_file(root.join("plugin.clap")).expect("file removed");
            std::os::unix::fs::symlink(outside.join("target"), root.join("plugin.clap"))
                .expect("symlink created");
            let (link_kind, _) = dir
                .inspect_entry(std::ffi::OsStr::new("plugin.clap"))
                .expect("symlink inspects");
            assert_eq!(link_kind, EntryKind::Link);
            assert!(matches!(
                dir.verify_entry(std::ffi::OsStr::new("plugin.clap"), file_kind, file_id),
                Err(PinRefusal::Link)
            ));
        }

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn verify_relative_non_link_path_accepts_plain_nested_file_and_refuses_links_and_non_canonical()
    {
        let temp = unique_temp_root("verify-rel-path");
        let root = temp.join("root");
        let nested = root.join("Contents").join("MacOS");
        let outside = temp.join("outside");
        std::fs::create_dir_all(&nested).expect("nested created");
        std::fs::create_dir_all(&outside).expect("outside created");
        std::fs::write(nested.join("Plugin"), b"module").expect("module written");
        std::fs::write(outside.join("Planted"), b"planted").expect("planted written");

        let dir = PinnedDirectory::open(&root).expect("root opens");
        assert!(dir
            .verify_relative_non_link_path(Path::new("Contents/MacOS/Plugin"))
            .is_ok());
        assert!(matches!(
            dir.verify_relative_non_link_path(Path::new("")),
            Err(PinRefusal::NotCanonical)
        ));
        assert!(matches!(
            dir.verify_relative_non_link_path(Path::new("Contents/../Contents/MacOS/Plugin")),
            Err(PinRefusal::NotCanonical)
        ));
        assert!(matches!(
            dir.verify_relative_non_link_path(Path::new("/abs/Plugin")),
            Err(PinRefusal::NotCanonical)
        ));

        #[cfg(unix)]
        {
            std::fs::remove_file(nested.join("Plugin")).expect("module removed");
            std::os::unix::fs::symlink(outside.join("Planted"), nested.join("Plugin"))
                .expect("module symlinked");
            assert!(matches!(
                dir.verify_relative_non_link_path(Path::new("Contents/MacOS/Plugin")),
                Err(PinRefusal::Link)
            ));

            std::fs::remove_dir_all(root.join("Contents")).expect("Contents removed");
            std::os::unix::fs::symlink(&outside, root.join("Contents"))
                .expect("Contents symlinked");
            assert!(matches!(
                dir.verify_relative_non_link_path(Path::new("Contents/MacOS/Plugin")),
                Err(PinRefusal::Link)
            ));
        }

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn open_child_named_and_inspect_entry_refuse_non_single_component_names() {
        let temp = unique_temp_root("single-component");
        let root = temp.join("root");
        std::fs::create_dir_all(root.join("sub").join("child")).expect("tree created");
        let dir = PinnedDirectory::open(&root).expect("root opens");

        for bad in ["", ".", "..", "sub/child", r"sub\child"] {
            let name = std::ffi::OsStr::new(bad);
            assert!(
                matches!(dir.open_child_named(name), Err(PinRefusal::NotCanonical)),
                "open_child_named should refuse {bad:?}"
            );
            assert!(
                matches!(dir.inspect_entry(name), Err(PinRefusal::NotCanonical)),
                "inspect_entry should refuse {bad:?}"
            );
        }

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn verify_optional_relative_non_link_path_allows_missing_and_non_links_and_refuses_links_and_dangling_links(
    ) {
        let temp = unique_temp_root("verify-optional-rel-path");
        let root = temp.join("root");
        let nested = root.join("Contents").join("MacOS");
        let outside = temp.join("outside");
        std::fs::create_dir_all(&nested).expect("nested created");
        std::fs::create_dir_all(&outside).expect("outside created");
        std::fs::write(nested.join("Plugin"), b"module").expect("module written");
        std::fs::write(outside.join("Planted"), b"planted").expect("planted written");

        let dir = PinnedDirectory::open(&root).expect("root opens");
        assert!(dir
            .verify_optional_relative_non_link_path(Path::new("Absent/MacOS/Plugin"))
            .is_ok());
        assert!(dir
            .verify_optional_relative_non_link_path(Path::new("Contents/MacOS/Missing"))
            .is_ok());
        assert!(dir
            .verify_optional_relative_non_link_path(Path::new("Contents/MacOS/Plugin"))
            .is_ok());
        assert!(matches!(
            dir.verify_optional_relative_non_link_path(Path::new("")),
            Err(PinRefusal::NotCanonical)
        ));
        assert!(matches!(
            dir.verify_optional_relative_non_link_path(Path::new(
                "Contents/../Contents/MacOS/Plugin"
            )),
            Err(PinRefusal::NotCanonical)
        ));
        assert!(matches!(
            dir.verify_optional_relative_non_link_path(Path::new("/abs/Plugin")),
            Err(PinRefusal::NotCanonical)
        ));

        #[cfg(unix)]
        {
            std::fs::remove_file(nested.join("Plugin")).expect("module removed");
            std::os::unix::fs::symlink(outside.join("Planted"), nested.join("Plugin"))
                .expect("module symlinked");
            assert!(matches!(
                dir.verify_optional_relative_non_link_path(Path::new("Contents/MacOS/Plugin")),
                Err(PinRefusal::Link)
            ));

            std::fs::remove_file(nested.join("Plugin")).expect("symlink removed");
            std::os::unix::fs::symlink(outside.join("DoesNotExist"), nested.join("Plugin"))
                .expect("dangling symlink created");
            assert!(matches!(
                dir.verify_optional_relative_non_link_path(Path::new("Contents/MacOS/Plugin")),
                Err(PinRefusal::Link)
            ));

            std::fs::remove_dir_all(root.join("Contents")).expect("Contents removed");
            std::os::unix::fs::symlink(&outside, root.join("Contents"))
                .expect("Contents symlinked");
            assert!(matches!(
                dir.verify_optional_relative_non_link_path(Path::new("Contents/MacOS/Plugin")),
                Err(PinRefusal::Link)
            ));
        }

        let _ = std::fs::remove_dir_all(&temp);
    }
}
