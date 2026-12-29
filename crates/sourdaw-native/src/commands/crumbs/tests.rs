//! Crumbs tests, grouped by behavior with shared fixtures in `support`.
//!
//! Every test here runs against the same public surface the command layer
//! exports; fixtures that build instances and rings live in `support`, and the
//! probes other modules call stay re-exported at this module's root.

use super::*;

use crate::commands::filesystem;
use crate::commands::graph::GraphRegistry;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use super::instance::ensure_crumbs_capture_headroom;
use super::recording::BEFORE_RETIRED_PCM;
use super::samples::load_sample_with_decoder;
use super::state::{new_crumbs_rings, retry_one_mirror, CrumbsRecordingState};
use crate::events::EventSink;
use crate::host::native_bridge::{
    CrumbsCommandSender, CrumbsPluginSlot, CrumbsSlotLifetime, NativeCrumbsCommand,
    NativePreparedTake, NativeTakeSession, PendingRecordingCommit, RecordBufferPair,
};
use crate::state::AppState;
use daw_dsp::crumbs::engine::{CrumbsEngine, CrumbsMetering};
use daw_dsp::crumbs::sample::SampleData;
use daw_dsp::crumbs::types::{CrumbsCommand, CrumbsMode, CrumbsParam, SampleId};
use daw_engine::scheduler::{GraphCommand, CRUMBS_CAPTURE_RESERVE};
use rtrb::Producer;

mod attach;
mod attach_fences;
mod capture;
mod commit_drain;
mod controls;
mod errors;
mod instance;
mod native_handoff;
mod samples;
mod support;
mod take_completion;
mod take_retirement;

pub(crate) use self::take_completion::{
    first_served_native_take_probe, joining_native_take_probe, replacement_native_take_probe,
};
pub(crate) use self::take_retirement::callback_lifecycle_probe;
