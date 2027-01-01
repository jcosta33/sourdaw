//! CLAP module cache tests, grouped by lifecycle and file identity.

use super::super::error::{module_file_fingerprint, ModuleFileFingerprint};
use super::*;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicIsize, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime};

mod file_identity;
mod lifecycle;
mod support;
