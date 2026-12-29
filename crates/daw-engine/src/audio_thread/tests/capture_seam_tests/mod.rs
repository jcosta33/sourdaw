use super::capture::{attach_capture, capture_side, take_capture_feed, CaptureFeedReceiver};
use super::handle::spawn_owned_audio_stream;
use super::stream::{open_requested_capture, PendingCapture};
use super::{
    new_capture_refusal_slot, new_input_latency_slot, new_output_stream_fault_slot,
    new_render_liveness, AudioThreadHandle,
};
use crate::capture::target_depth_frames;
use crate::device::{
    CaptureFn, InputBackend, InputOpenRefusal, InputOpenRequest, NegotiatedInput, OpenInput,
    StreamErrorFn,
};
use crate::engine_events::{engine_event_channel, EngineEvent, StreamErrorKind, StreamSide};
use rtrb::{Consumer, RingBuffer};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use super::*;
use support::*;

mod capture_period_regressions;
mod observation;
mod open;
mod refusals;
mod registration;
mod support;
