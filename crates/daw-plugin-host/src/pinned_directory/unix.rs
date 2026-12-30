//! Unix handle-relative directory opening, identity, listing and inspection.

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
