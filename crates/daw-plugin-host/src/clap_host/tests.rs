//! The CLAP host callback tests, grouped by behavior with shared fixtures in support.

use super::descriptor::*;
use super::state::pack_editor_size;
use super::*;

use crate::traits::{EditorClosed, EditorVisibility, EditorWindowAsks};
use clap_sys::ext::latency::{clap_host_latency, CLAP_EXT_LATENCY};
use clap_sys::ext::params::{clap_host_params, CLAP_EXT_PARAMS};
use clap_sys::ext::tail::{clap_host_tail, CLAP_EXT_TAIL};
use clap_sys::host::clap_host;
use std::sync::atomic::Ordering;

mod editor_window;
mod latency;
mod params_and_state;
mod support;
