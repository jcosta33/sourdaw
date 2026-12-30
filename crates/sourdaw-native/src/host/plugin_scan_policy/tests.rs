//! Scan policy tests, grouped by behavior.

#[cfg(target_os = "windows")]
use super::roots::windows_known_folders;
use super::roots::windows_scan_roots;
use super::*;
use crate::host::plugin_folder_grants;
use crate::host::plugin_folder_grants::test_support::TempTree;
use crate::host::plugin_folder_grants::ForbiddenRoots;
use daw_plugin_host::pinned_directory::PinnedDirectory;
#[cfg(unix)]
use std::fs;
use std::path::{Path, PathBuf};

mod granted_folders;
mod platform_roots;
