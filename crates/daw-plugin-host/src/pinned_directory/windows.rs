//! Windows handle-relative directory opening, identity, listing and inspection.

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
