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

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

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

#[cfg(unix)]
pub use unix::Entries;

#[cfg(windows)]
pub use windows::Entries;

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

#[cfg(test)]
mod tests;
