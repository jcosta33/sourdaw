//! Push path for the parameter edits a plugin makes on its own.
//!
//! A user riding a knob inside a plugin's editor changes the plugin and tells
//! this host nothing unless the host reads the events the plugin emits. Both
//! formats emit them from the audio path — CLAP inside `process()`, VST3 from a
//! component-handler callback that may land there — so the backend writes them
//! into a preallocated wait-free queue and this thread drains it.
//!
//! ## Why this one polls when every other watcher blocks
//!
//! The latency and host-request watchers block in `recv()` because the callback
//! that wakes them runs on the plugin's main thread, where allocating a `String`
//! and sending on a channel is allowed. This one has no such callback: the
//! events arrive on the audio thread, which may not allocate, lock, or make a
//! syscall — so it cannot send, and nothing else knows an event happened.
//!
//! What it can do is set one process-global flag, and that is exactly what the
//! capture site does. This thread wakes on a short timer, reads that flag, and
//! goes straight back to sleep when it is clear: an idle session costs one
//! relaxed atomic load per tick and touches no lock at all. Only a tick that
//! finds the flag raised takes the instance map.
//!
//! ## What it does not take
//!
//! The drain never takes the `SharedHostedPlugin` control seam. That seam can
//! wait on the audio thread, and the audio thread bypasses a plugin whose lock
//! is held — so a drain that took it would trade a knob's UI latency for a
//! dropout. The queue is reached through an `Arc` cloned off the runtime once at
//! load, and draining it is wait-free on both sides.
//!
//! ## Why the flush answer lives here too
//!
//! CLAP `request_flush` is thread-safe but cannot be called from the audio
//! thread. The backend records the request and raises a process-wide hint.
//! Active instances are served under the exclusive control seam. An inactive
//! CLAP instance is carried to the registered UI thread, with a bounded hop;
//! requests that cannot reach their owner remain pending for a later tick.
//!
//! ## And the tail, process-failure, and editor-resize answers
//!
//! `clap_host_tail.changed` is annotated `[audio-thread]`, and a plugin that
//! fails a `process()` call fails it on that thread by definition. Both are
//! therefore in the same position as the flush: no channel, no allocation,
//! nothing but a flag and a process-wide hint. This thread is already the one
//! that wakes on those hints, so it reads them too and hands each to the module
//! that owns what it means — [`crate::host::tail_watcher`] and
//! [`crate::host::process_refusal_reporter`]. A second thread on a second timer
//! would cost a wake per frame to answer an ask that arrives once in a session.
//!
//! `gui.request_resize` is `[thread-safe]` and so sits in that same position:
//! recorded as a size slot plus this thread's hint, with the tick handing the
//! apply leg to
//! [`crate::host::plugin_host_requests::apply_pending_editor_resizes`]. That
//! leg takes the control seam, under the same refuse-rather-than-wait rule the
//! flush answer already follows, so a busy instance defers to the next tick
//! rather than parking the feed.

use crate::events::{EventSink, EventSinkExt};
use crate::host::hosted_reload::{HostedPluginDocument, HostedReloadReceipt};
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_editor_asks::answer_pending_editor_window_asks;
use crate::host::plugin_host_requests::{
    apply_pending_editor_resizes, is_registered_ui_thread, registered_ui_thread,
};
use crate::host::process_refusal_reporter::report_pending_process_refusals;
use crate::host::service_watcher::publish_pending_service_changes;
use crate::host::tail_watcher::publish_pending_tail_changes;
use crate::host::{all_engine_runtimes, CommandPlugins};
use crate::state::EnginePluginInstanceData;
use daw_plugin_host::parameter_events::{pair_vst3_gestures, Vst3EventOrigin, Vst3PairedEvents};
use daw_plugin_host::vst3_wrapper::Vst3ControllerCohort;
use daw_plugin_host::{
    is_empty_batch, pair_gestures, signal_pending_parameter_flush,
    take_pending_editor_resize_signal, take_pending_parameter_events_signal,
    take_pending_parameter_flush_signal, take_pending_process_refusal_signal,
    take_pending_service_change_signal, take_pending_tail_change_signal, AudioPlugin,
    PairedParameterEvents, PluginParameterEvent, PluginParameterEventKind,
    PluginParameterEventQueue,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

/// Wire event name. The TS listener mirrors this string verbatim — never rename.
pub const PLUGIN_PARAMETER_EVENTS_EVENT: &str = "plugin-parameter-events";

/// How long the drain sleeps between ticks.
///
/// One frame. A plugin edit drives a control the user is watching and, once
/// automation recording consumes it, the resolution of the lane it writes — so
/// coarser than a frame is visibly laggy, and finer buys nothing a 60 Hz
/// renderer can show.
const DRAIN_INTERVAL: Duration = Duration::from_millis(16);

/// How long answering one flush may wait for the audio thread to release an
/// instance.
///
/// This is the only wait the flush leg makes — `try_with_control` refuses the
/// control gate rather than queueing on it — and it is a fraction of the two
/// seconds a plugin command allows, because it is sized for the audio thread
/// holding the seam for the length of a block, not for a command of unbounded
/// duration. A visit that could not get in raises the hint again, so the next
/// tick tries and the ask is not lost.
const FLUSH_CONTROL_TIMEOUT: Duration = Duration::from_millis(50);

/// One plugin-originated parameter event, as the renderer reads it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginParameterEventKindDto {
    /// The user took hold of this parameter inside the plugin's editor.
    GestureBegin,
    /// The plugin set this parameter to `value`.
    Value,
    /// The user let go.
    GestureEnd,
}

/// Payload element of `plugin-parameter-events`. snake_case on the wire, like
/// every other plugin DTO.
///
/// `value` is present only on a `value` event: a gesture boundary reports that
/// the user took hold or let go and carries no setting, and inventing one here
/// would be a reading the plugin never made.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PluginParameterEventDto {
    pub param_id: u32,
    pub kind: PluginParameterEventKindDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
}

/// Payload of `plugin-parameter-events`: one instance's edits, in the order the
/// plugin produced them.
///
/// Batched rather than one event per edit because a continuous ride emits a
/// value per block, and a per-edit IPC message would put thousands of round
/// trips a second on the renderer for one knob.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PluginParameterEvents {
    pub instance_id: String,
    pub events: Vec<PluginParameterEventDto>,
}

type EnginePlugins = Arc<Mutex<HashMap<String, EnginePluginInstanceData>>>;

/// Set once, when the drain thread starts, so a second `start` is ignored.
static DRAIN_STARTED: AtomicBool = AtomicBool::new(false);

/// The gestures each instance currently has open, carried between ticks.
///
/// A gesture opens in one block and closes in another, so the pairing rule needs
/// memory across drains: without it every tick would see an unbalanced fragment
/// and either drop the close or invent an open.
#[derive(Default)]
struct OpenGestureState {
    stream_id: Option<String>,
    open: HashSet<u32>,
}
type OpenGestures = HashMap<String, OpenGestureState>;

#[derive(Serialize)]
struct Vst3EventEvidence {
    source: Option<&'static str>,
    ordinal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    report_boundary: Option<Vst3ReportBoundary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    report_ordinal: Option<String>,
    synthetic: bool,
}

#[derive(Serialize)]
struct Vst3ReportBoundary {
    issued: String,
    dropped: u32,
}

#[derive(Serialize)]
struct Vst3ReportTarget {
    param_id: u32,
    report_ordinal: Option<String>,
    known_read_only: bool,
    accepted: bool,
}

#[derive(Serialize)]
struct Vst3ReportCohort {
    source_cut: Option<String>,
    report_boundary: Option<Vst3ReportBoundary>,
    roster_revision: Option<String>,
    source_ordinals: Vec<String>,
    targets: Vec<Vst3ReportTarget>,
    complete: bool,
}

#[derive(Serialize)]
struct Vst3CaptureEvidence {
    stream_id: String,
    capture_complete: bool,
    history_eligible: bool,
    events: Vec<Vst3EventEvidence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    report_cohort: Option<Vst3ReportCohort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    readonly_coverage: Option<Vst3ReadonlyCoverageDto>,
}

#[derive(Serialize)]
struct Vst3ReadonlyCoverageDto {
    source_from: String,
    source_through: String,
    report_boundary: Vst3ReportBoundary,
    roster_revision: String,
}

#[derive(Serialize)]
struct Vst3ParameterEvents {
    #[serde(flatten)]
    legacy: PluginParameterEvents,
    vst3_capture: Vst3CaptureEvidence,
}

const MAX_TICK_STREAMS: usize = 128;
const MAX_TICK_SOURCES: usize = 128;

#[derive(Default)]
struct TickEvidence {
    streams: Vec<TickStreamEvidence>,
    overflow: bool,
}

struct TickStreamEvidence {
    instance_id: String,
    stream_id: String,
    ordinals: Vec<usize>,
    invalid: bool,
}

impl TickEvidence {
    fn ordinal_count(&self, instance_id: &str, stream_id: &str) -> usize {
        self.streams
            .iter()
            .find(|stream| stream.instance_id == instance_id && stream.stream_id == stream_id)
            .map_or(0, |stream| stream.ordinals.len())
    }

    fn ordinals_since(&self, instance_id: &str, stream_id: &str, start: usize) -> Option<&[usize]> {
        if self.overflow {
            return None;
        }
        let stream = self.streams.iter().find(|stream| {
            stream.instance_id == instance_id && stream.stream_id == stream_id && !stream.invalid
        })?;
        stream.ordinals.get(start..)
    }

    fn observe(
        &mut self,
        instance_id: &str,
        stream_id: &str,
        mut open: HashSet<u32>,
        paired: &Vst3PairedEvents,
        complete: bool,
    ) {
        let index =
            match self.streams.iter().position(|stream| {
                stream.instance_id == instance_id && stream.stream_id == stream_id
            }) {
                Some(index) => index,
                None if self.streams.len() < MAX_TICK_STREAMS => {
                    self.streams.push(TickStreamEvidence {
                        instance_id: instance_id.to_string(),
                        stream_id: stream_id.to_string(),
                        ordinals: Vec::new(),
                        invalid: false,
                    });
                    self.streams.len() - 1
                }
                None => {
                    self.overflow = true;
                    return;
                }
            };
        let stream = &mut self.streams[index];
        if !complete {
            stream.invalid = true;
            return;
        }
        if paired.events.len() > MAX_TICK_SOURCES {
            stream.invalid = true;
            return;
        }
        let mut last_controller = HashMap::new();
        for event in &paired.events {
            if event.origin == Some(Vst3EventOrigin::Controller) {
                let Some(ordinal) = event.ordinal else {
                    stream.invalid = true;
                    return;
                };
                if last_controller
                    .insert(event.event.param_id, ordinal)
                    .is_some_and(|previous| previous >= ordinal)
                {
                    stream.invalid = true;
                    return;
                }
            }
        }
        let mut ordered: Vec<_> = paired
            .events
            .iter()
            .filter(|event| !event.synthetic)
            .collect();
        if ordered.iter().any(|event| event.ordinal.is_none()) {
            stream.invalid = true;
            return;
        }
        ordered.sort_unstable_by_key(|event| event.ordinal);
        for event in ordered {
            let candidate = match (event.origin, event.event.kind) {
                (Some(Vst3EventOrigin::Controller), PluginParameterEventKind::GestureBegin) => {
                    if event.report_boundary.is_none() {
                        stream.invalid = true;
                        return;
                    }
                    open.insert(event.event.param_id);
                    true
                }
                (Some(Vst3EventOrigin::Controller), PluginParameterEventKind::GestureEnd) => {
                    let was_open = open.remove(&event.event.param_id);
                    if was_open && event.report_boundary.is_none() {
                        stream.invalid = true;
                        return;
                    }
                    was_open
                }
                (Some(Vst3EventOrigin::Controller), PluginParameterEventKind::Value) => {
                    open.contains(&event.event.param_id)
                }
                (Some(Vst3EventOrigin::Processor), PluginParameterEventKind::Value) => {
                    if open.contains(&event.event.param_id) && event.report_ordinal.is_none() {
                        stream.invalid = true;
                        return;
                    }
                    open.contains(&event.event.param_id)
                }
                _ => false,
            };
            if candidate {
                let Some(ordinal) = event.ordinal else {
                    stream.invalid = true;
                    return;
                };
                if stream.ordinals.len() == MAX_TICK_SOURCES {
                    stream.invalid = true;
                    return;
                }
                stream.ordinals.push(ordinal);
            }
        }
    }
}

struct DrainTarget {
    instance_id: String,
    queue: Arc<PluginParameterEventQueue>,
    receipt: Option<Arc<Mutex<HostedReloadReceipt>>>,
}

fn to_dto(event: PluginParameterEvent) -> PluginParameterEventDto {
    match event.kind {
        PluginParameterEventKind::GestureBegin => PluginParameterEventDto {
            param_id: event.param_id,
            kind: PluginParameterEventKindDto::GestureBegin,
            value: None,
        },
        PluginParameterEventKind::Value => PluginParameterEventDto {
            param_id: event.param_id,
            kind: PluginParameterEventKindDto::Value,
            value: Some(event.value),
        },
        PluginParameterEventKind::GestureEnd => PluginParameterEventDto {
            param_id: event.param_id,
            kind: PluginParameterEventKindDto::GestureEnd,
            value: None,
        },
    }
}

/// Decide what one instance's drained batch should emit.
///
/// Split out from the thread body so the emit rule is testable without a live
/// plugin or an event sink. A batch with nothing in it emits nothing: a tick
/// that found the signal raised for one instance still visits the others, and an
/// empty event would have the renderer re-render for no change.
pub fn parameter_events_payload(
    instance_id: &str,
    batch: PairedParameterEvents,
) -> Option<PluginParameterEvents> {
    if is_empty_batch(&batch) {
        return None;
    }

    Some(PluginParameterEvents {
        instance_id: instance_id.to_string(),
        events: batch.events.into_iter().map(to_dto).collect(),
    })
}

/// Drain one instance's queue and pair the gestures it holds open.
///
/// Reports the drop count separately from the events so the caller can say so
/// once, rather than the renderer inferring loss from a gesture that closed
/// without the user letting go.
fn drain_instance(
    queue: &PluginParameterEventQueue,
    open: &mut HashSet<u32>,
) -> PairedParameterEvents {
    let mut drained = Vec::new();
    queue.drain(&mut drained);
    pair_gestures(open, drained, queue.take_dropped())
}

/// Every engine-owned instance that has a parameter queue, and its queue.
///
/// Cloned out under the map lock and answered as owned handles, so the drain
/// itself — and the emit after it — runs with no lock held. A drain that kept
/// the map locked would block every plugin command for as long as it ran.
fn queues_to_drain(engine_plugins: &EnginePlugins) -> Vec<DrainTarget> {
    let Ok(guard) = engine_plugins.lock() else {
        eprintln!("[Plugin] parameter-event drain failed to lock engine_plugins");
        return Vec::new();
    };

    guard
        .iter()
        .filter_map(|(instance_id, instance)| {
            let queue = Arc::clone(instance.parameter_events.as_ref()?);
            let receipt = instance.runtime.reload_receipt.clone();
            Some(DrainTarget {
                instance_id: instance_id.clone(),
                queue,
                receipt,
            })
        })
        .collect()
}

/// One drain pass over every instance.
#[cfg(test)]
fn drain_once(
    engine_plugins: &EnginePlugins,
    open_gestures: &mut OpenGestures,
    events: &dyn EventSink,
) {
    let queues = queues_to_drain(engine_plugins);
    drain_targets(queues, open_gestures, events);
}

#[cfg(test)]
fn drain_targets(
    queues: Vec<DrainTarget>,
    open_gestures: &mut OpenGestures,
    events: &dyn EventSink,
) {
    drain_targets_with_evidence(queues, open_gestures, events, &mut TickEvidence::default());
}

fn drain_targets_with_evidence(
    queues: Vec<DrainTarget>,
    open_gestures: &mut OpenGestures,
    events: &dyn EventSink,
    tick: &mut TickEvidence,
) {
    open_gestures.retain(|id, _| queues.iter().any(|target| &target.instance_id == id));
    for target in queues {
        // The receipt is the owner handoff lock. Select its stream and drain
        // the queue while holding it, without the engine map or any vendor seam.
        let owned_batch = if let Some(receipt) = &target.receipt {
            let Ok(receipt) = receipt.lock() else {
                continue;
            };
            if receipt.is_vst3 {
                let Some(stream) = receipt.vst3_stream.clone() else {
                    continue;
                };
                if !Arc::ptr_eq(&stream.queue, &target.queue) {
                    continue;
                }
                let Some(batch) = target.queue.drain_vst3() else {
                    continue;
                };
                Some((stream, batch))
            } else {
                None
            }
        } else {
            None
        };
        let state = open_gestures.entry(target.instance_id.clone()).or_default();
        let stream_id = owned_batch.as_ref().map(|(stream, _)| stream.id.clone());
        if state.stream_id != stream_id {
            state.open.clear();
            state.stream_id = stream_id;
        }
        let Some((stream, batch)) = owned_batch else {
            let batch = drain_instance(&target.queue, &mut state.open);
            if batch.dropped > 0 {
                eprintln!("[Plugin] dropped {} parameter events from instance {}: the drain fell behind the plugin", batch.dropped, target.instance_id);
            }
            if let Some(payload) = parameter_events_payload(&target.instance_id, batch) {
                events.emit(PLUGIN_PARAMETER_EVENTS_EVENT, payload);
            }
            continue;
        };
        if batch.dropped > 0 {
            eprintln!("[Plugin] dropped {} parameter events from instance {}: the drain fell behind the plugin", batch.dropped, target.instance_id);
        }
        let floor = stream.floor;
        let current: Vec<_> = batch
            .events
            .into_iter()
            .filter(|event| match event.ordinal {
                Some(ordinal) => ordinal > floor,
                None => event.origin.is_some(),
            })
            .collect();
        let release =
            batch.unknown_refusal || batch.refused_ordinal.is_some_and(|ordinal| ordinal > floor);
        let evidence_overflow = current.len() > MAX_TICK_SOURCES;
        let open_before = if evidence_overflow {
            HashSet::new()
        } else {
            current
                .iter()
                .filter_map(|event| {
                    state
                        .open
                        .contains(&event.event.param_id)
                        .then_some(event.event.param_id)
                })
                .collect()
        };
        let paired = pair_vst3_gestures(&mut state.open, current, u32::from(release));
        let capture_complete = batch.history_eligible && !paired.malformed_controller;
        if paired.events.is_empty() && capture_complete {
            continue;
        }
        let ordinal_start = tick.ordinal_count(&target.instance_id, &stream.id);
        tick.observe(
            &target.instance_id,
            &stream.id,
            open_before,
            &paired,
            capture_complete && !evidence_overflow,
        );
        let readonly_coverage = target.receipt.as_ref().and_then(|receipt| {
            let mut receipt = receipt.try_lock().ok()?;
            let active = receipt.vst3_stream.as_mut()?;
            if active.id != stream.id || !Arc::ptr_eq(&active.queue, &target.queue) {
                return None;
            }
            let ordinals = tick
                .ordinals_since(&target.instance_id, &stream.id, ordinal_start)
                .unwrap_or(&[]);
            let proof = active.carry_readonly_fragment(&paired, ordinals)?;
            Some(Vst3ReadonlyCoverageDto {
                source_from: proof.source_from.to_string(),
                source_through: proof.source_through.to_string(),
                report_boundary: Vst3ReportBoundary {
                    issued: proof.report_through.0.to_string(),
                    dropped: proof.report_through.1,
                },
                roster_revision: proof.roster_revision.to_string(),
            })
        });
        let mut raw = Vec::with_capacity(paired.events.len());
        let mut evidence = Vec::with_capacity(paired.events.len());
        for event in paired.events {
            raw.push(to_dto(event.event));
            evidence.push(Vst3EventEvidence {
                source: event.origin.map(|source| match source {
                    Vst3EventOrigin::Controller => "controller",
                    Vst3EventOrigin::Processor => "processor",
                }),
                ordinal: event.ordinal.map(|ordinal| ordinal.to_string()),
                report_boundary: event.report_boundary.map(|cut| Vst3ReportBoundary {
                    issued: cut.issued.to_string(),
                    dropped: cut.dropped,
                }),
                report_ordinal: event.report_ordinal.map(|ordinal| ordinal.to_string()),
                synthetic: event.synthetic,
            });
        }
        events.emit(
            PLUGIN_PARAMETER_EVENTS_EVENT,
            Vst3ParameterEvents {
                legacy: PluginParameterEvents {
                    instance_id: target.instance_id,
                    events: raw,
                },
                vst3_capture: Vst3CaptureEvidence {
                    stream_id: stream.id,
                    capture_complete,
                    history_eligible: false,
                    events: evidence,
                    report_cohort: None,
                    readonly_coverage,
                },
            },
        );
    }
}

/// Failed UI hops are throttled by owner, not by a reusable instance id.
static INACTIVE_FLUSH_RETRY: Mutex<Vec<(Weak<SharedHostedPlugin>, Instant)>> =
    Mutex::new(Vec::new());
static INACTIVE_FLUSH_LAST: Mutex<Option<String>> = Mutex::new(None);
const INACTIVE_FLUSH_RETRY_DELAY: Duration = Duration::from_millis(100);
const INACTIVE_FLUSH_HOP_BUDGET: Duration = Duration::from_millis(10);

fn inactive_flush_admitted(runtime: &Arc<SharedHostedPlugin>) -> bool {
    let mut retries = INACTIVE_FLUSH_RETRY
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    retries.retain(|(owner, until)| owner.strong_count() > 0 && *until > Instant::now());
    !retries
        .iter()
        .any(|(owner, _)| owner.ptr_eq(&Arc::downgrade(runtime)))
}

fn clear_inactive_flush_retry(runtime: &Arc<SharedHostedPlugin>) {
    let owner = Arc::downgrade(runtime);
    INACTIVE_FLUSH_RETRY
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .retain(|(candidate, _)| !candidate.ptr_eq(&owner));
}

fn retry_inactive_flush(runtime: &Arc<SharedHostedPlugin>) {
    if runtime.ensure_public_control_allowed().is_err() {
        return;
    }
    let mut retries = INACTIVE_FLUSH_RETRY
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let owner = Arc::downgrade(runtime);
    retries.retain(|(candidate, _)| !candidate.ptr_eq(&owner));
    retries.push((owner, Instant::now() + INACTIVE_FLUSH_RETRY_DELAY));
    signal_pending_parameter_flush();
}

enum InactiveFlushResult {
    Answered,
    Retry,
    Rescan,
    Replaced,
    Stale,
}

struct PendingCohort {
    instance_id: String,
    runtime: Arc<SharedHostedPlugin>,
    receipt: Arc<Mutex<HostedReloadReceipt>>,
    owner: HostedPluginDocument,
    stream_id: String,
    queue: Arc<PluginParameterEventQueue>,
    cohort: Vst3ControllerCohort,
    witness: daw_plugin_host::vst3_host::Vst3ControllerReportWitness,
}

fn selected_vst3_owner(
    runtime: &Arc<SharedHostedPlugin>,
) -> Option<(
    Arc<Mutex<HostedReloadReceipt>>,
    HostedPluginDocument,
    String,
    Arc<PluginParameterEventQueue>,
)> {
    let receipt = Arc::clone(runtime.reload_receipt.as_ref()?);
    let (owner, stream_id, queue) = {
        let current = receipt.try_lock().ok()?;
        if !current.is_vst3 {
            return None;
        }
        let stream = current.vst3_stream.as_ref()?;
        (
            current.owner.clone(),
            stream.id.clone(),
            Arc::clone(&stream.queue),
        )
    };
    Some((receipt, owner, stream_id, queue))
}

fn emit_vst3_cohorts(
    engine_plugins: &EnginePlugins,
    tick: &TickEvidence,
    cohorts: Vec<PendingCohort>,
    events: &dyn EventSink,
) {
    if tick.overflow {
        return;
    }
    for pending in cohorts {
        let still_current = engine_plugins
            .try_lock()
            .ok()
            .and_then(|map| {
                map.get(&pending.instance_id).map(|entry| {
                    Arc::ptr_eq(&entry.runtime, &pending.runtime)
                        && entry
                            .parameter_events
                            .as_ref()
                            .is_some_and(|queue| Arc::ptr_eq(queue, &pending.queue))
                        && entry
                            .runtime
                            .reload_receipt
                            .as_ref()
                            .is_some_and(|receipt| Arc::ptr_eq(receipt, &pending.receipt))
                })
            })
            .unwrap_or(false);
        if !still_current {
            continue;
        }
        let owner_matches = pending.receipt.try_lock().ok().is_some_and(|mut receipt| {
            if receipt.owner != pending.owner {
                return false;
            }
            let Some(stream) = receipt.vst3_stream.as_mut() else {
                return false;
            };
            if stream.id != pending.stream_id || !Arc::ptr_eq(&stream.queue, &pending.queue) {
                return false;
            }
            stream.advance_readonly_coverage(&pending.cohort, &pending.witness);
            true
        });
        if !owner_matches {
            continue;
        }
        let Some(source) = tick.streams.iter().find(|source| {
            source.instance_id == pending.instance_id
                && source.stream_id == pending.stream_id
                && !source.invalid
                && !source.ordinals.is_empty()
        }) else {
            continue;
        };
        let Some(source_cut) = pending.cohort.source_cut else {
            continue;
        };
        let Some(roster_revision) = pending.cohort.roster_revision else {
            continue;
        };
        if source.ordinals.iter().any(|ordinal| *ordinal > source_cut)
            || pending.queue.vst3_quiescent_cut() != Some(source_cut)
            || pending.queue.vst3_roster_revision() != Some(roster_revision)
        {
            continue;
        }
        let report_boundary =
            pending
                .cohort
                .report_cut
                .map(|(issued, dropped)| Vst3ReportBoundary {
                    issued: issued.to_string(),
                    dropped,
                });
        let targets = pending.cohort.targets[..pending.cohort.target_count]
            .iter()
            .map(|target| Vst3ReportTarget {
                param_id: target.param_id,
                report_ordinal: target.report_ordinal.map(|ordinal| ordinal.to_string()),
                known_read_only: target.known_read_only,
                accepted: target.accepted,
            })
            .collect();
        events.emit(
            PLUGIN_PARAMETER_EVENTS_EVENT,
            Vst3ParameterEvents {
                legacy: PluginParameterEvents {
                    instance_id: pending.instance_id,
                    events: Vec::new(),
                },
                vst3_capture: Vst3CaptureEvidence {
                    stream_id: pending.stream_id,
                    capture_complete: pending.cohort.complete,
                    history_eligible: false,
                    events: Vec::new(),
                    readonly_coverage: None,
                    report_cohort: Some(Vst3ReportCohort {
                        source_cut: Some(source_cut.to_string()),
                        report_boundary,
                        roster_revision: Some(roster_revision.to_string()),
                        source_ordinals: source.ordinals.iter().map(usize::to_string).collect(),
                        targets,
                        complete: pending.cohort.complete,
                    }),
                },
            },
        );
    }
}

/// Visit active runtimes directly and carry one inactive CLAP flush to the UI.
fn flush_pending_parameters(engine_plugins: &EnginePlugins) -> (bool, Vec<PendingCohort>) {
    let mut answered = false;
    let mut cohorts = Vec::new();
    let mut inactive = Vec::new();
    for (instance_id, runtime) in all_engine_runtimes(engine_plugins, "parameter flush") {
        let visit = match runtime.try_control_visit() {
            Ok(visit) => visit,
            Err(error) => {
                retry_unanswered_flush(&runtime, &instance_id, &error);
                continue;
            }
        };
        let selected = selected_vst3_owner(&runtime);
        let selected_queue = selected.as_ref().map(|(_, _, _, queue)| queue);
        let pending = visit.with_seam(FLUSH_CONTROL_TIMEOUT, |plugin| {
            if plugin.has_inactive_parameter_flush() {
                return Ok::<_, std::convert::Infallible>((true, None, None));
            }
            plugin.flush_parameters_off_audio_thread();
            let cohort = plugin.take_vst3_controller_cohort();
            let same_queue = selected_queue.is_some_and(|expected| {
                plugin
                    .parameter_event_queue()
                    .is_some_and(|actual| Arc::ptr_eq(&actual, expected))
            });
            let witness = if same_queue && cohort.is_some() {
                plugin.vst3_controller_report_witness()
            } else {
                None
            };
            Ok((false, cohort.filter(|_| same_queue), witness))
        });
        match pending {
            Ok((true, _, _)) => inactive.push((instance_id.clone(), Arc::clone(&runtime))),
            Ok((false, cohort, witness)) => {
                clear_inactive_flush_retry(&runtime);
                answered = true;
                if let (Some(cohort), Some(witness), Some((receipt, owner, stream_id, queue))) =
                    (cohort, witness, selected)
                {
                    if cohorts.len() < MAX_TICK_STREAMS {
                        cohorts.push(PendingCohort {
                            instance_id: instance_id.clone(),
                            runtime: Arc::clone(&runtime),
                            receipt,
                            owner,
                            stream_id,
                            queue,
                            cohort,
                            witness,
                        });
                    }
                }
            }
            Err(error) => retry_unanswered_flush(&runtime, &instance_id, &error),
        }
    }
    if inactive.is_empty() {
        return (answered, cohorts);
    }
    inactive.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    let pending_count = inactive.len();
    let admitted: Vec<_> = inactive
        .into_iter()
        .filter(|(_, runtime)| inactive_flush_admitted(runtime))
        .collect();
    if admitted.is_empty() {
        signal_pending_parameter_flush();
        return (answered, cohorts);
    }
    if pending_count > 1 {
        signal_pending_parameter_flush();
    }
    let mut last = INACTIVE_FLUSH_LAST
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let index = last
        .as_ref()
        .and_then(|last| admitted.iter().position(|(id, _)| id > last))
        .unwrap_or(0);
    let (instance_id, runtime) = &admitted[index];
    *last = Some(instance_id.clone());
    drop(last);
    let visit = match runtime.try_control_visit() {
        Ok(visit) => visit,
        Err(error) => {
            retry_unanswered_flush(runtime, instance_id, &error);
            return (answered, cohorts);
        }
    };
    let Some(ui) = registered_ui_thread() else {
        retry_inactive_flush(runtime);
        return (answered, cohorts);
    };
    let expected_ui = Arc::clone(&ui);
    let owner = Arc::clone(runtime);
    let instances = Arc::clone(engine_plugins);
    let id = instance_id.clone();
    let reached = visit.on_ui_thread_within(
        ui.as_ref(),
        INACTIVE_FLUSH_HOP_BUDGET,
        INACTIVE_FLUSH_HOP_BUDGET,
        move |plugin| {
            if !matches!(is_registered_ui_thread(&expected_ui), Ok(true)) {
                return InactiveFlushResult::Retry;
            }
            match instances.try_lock() {
                Ok(instances) => match instances.get(&id) {
                    Some(entry) if Arc::ptr_eq(&entry.runtime, &owner) => {}
                    Some(_) => return InactiveFlushResult::Replaced,
                    None => return InactiveFlushResult::Stale,
                },
                Err(_) => return InactiveFlushResult::Retry,
            }
            if owner.ensure_public_control_allowed().is_err() {
                return InactiveFlushResult::Stale;
            }
            if !plugin.has_inactive_parameter_flush() {
                return InactiveFlushResult::Rescan;
            }
            plugin.flush_inactive_parameters_on_main_thread();
            InactiveFlushResult::Answered
        },
    );
    match reached {
        Ok(InactiveFlushResult::Answered) => {
            clear_inactive_flush_retry(runtime);
            answered = true;
        }
        Ok(InactiveFlushResult::Stale) => {}
        Ok(InactiveFlushResult::Rescan | InactiveFlushResult::Replaced) => {
            signal_pending_parameter_flush()
        }
        Ok(InactiveFlushResult::Retry) | Err(_) => retry_inactive_flush(runtime),
    }
    (answered, cohorts)
}

/// Raise the hint again for an instance the flush could not reach.
///
/// Only for one still accepting public control. That is the difference between a
/// control path busy right now — the audio thread is inside a block, and the next
/// tick finds it free — and an instance unloading or retired, which would refuse
/// every retry and turn the hint into a tick-forever spin.
fn retry_unanswered_flush(
    runtime: &SharedHostedPlugin,
    instance_id: &str,
    error: &dyn std::fmt::Display,
) {
    if runtime.ensure_public_control_allowed().is_err() {
        return;
    }

    eprintln!(
        "[Plugin] parameter flush could not reach instance {}, retrying: {}",
        instance_id, error
    );
    signal_pending_parameter_flush();
}

/// One pass of the drain thread, once its sleep is over.
///
/// Every hint is read independently, because no ask implies another: a plugin
/// that emitted an edit took no lock to say so, one asking for a flush or a new
/// editor size needs one, and one announcing a new tail or a failed block is
/// saying something about neither.
fn run_tick(
    engine_plugins: &EnginePlugins,
    command_plugins: &CommandPlugins,
    open_gestures: &mut OpenGestures,
    events: &dyn EventSink,
) {
    let mut tick = TickEvidence::default();
    if take_pending_parameter_events_signal() {
        drain_targets_with_evidence(
            queues_to_drain(engine_plugins),
            open_gestures,
            events,
            &mut tick,
        );
    }

    if take_pending_parameter_flush_signal() {
        let (answered, cohorts) = flush_pending_parameters(engine_plugins);
        if answered {
            // Preserve the ordinary second drain before supplemental evidence.
            take_pending_parameter_events_signal();
            drain_targets_with_evidence(
                queues_to_drain(engine_plugins),
                open_gestures,
                events,
                &mut tick,
            );
        }
        emit_vst3_cohorts(engine_plugins, &tick, cohorts, events);
    }

    if take_pending_tail_change_signal() {
        publish_pending_tail_changes(engine_plugins, events);
    }

    if take_pending_service_change_signal() {
        publish_pending_service_changes(engine_plugins, events);
    }

    if take_pending_process_refusal_signal() {
        report_pending_process_refusals(engine_plugins);
    }

    if take_pending_editor_resize_signal() {
        apply_pending_editor_resizes(engine_plugins, command_plugins);
        answer_pending_editor_window_asks(engine_plugins, command_plugins);
    }
}

/// Start the drain thread. Idempotent: a second call is ignored.
///
/// Takes the command-owned store beside the engine's, because an editor opens
/// on a dormant instance too and the editor legs of the tick serve both.
pub fn start(
    events: Arc<dyn EventSink>,
    engine_plugins: EnginePlugins,
    command_plugins: CommandPlugins,
) {
    if DRAIN_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }

    let spawned = std::thread::Builder::new()
        .name("plugin-parameter-events".to_string())
        .spawn(move || {
            let mut open_gestures = OpenGestures::new();
            loop {
                std::thread::sleep(DRAIN_INTERVAL);
                run_tick(
                    &engine_plugins,
                    &command_plugins,
                    &mut open_gestures,
                    &*events,
                );
            }
        });

    if let Err(error) = spawned {
        eprintln!(
            "[Plugin] failed to start the plugin parameter event drain: {}",
            error
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::plugin_editor_asks::editor_window_host;
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;
    use crate::host::plugin_window::{PluginEditorWindow, PluginWindowHost};
    use crate::host::tail_watcher::publish_pending_tail_changes_within;
    use crate::state::PluginInstanceData;
    use daw_engine::timeline::DeviceKind;
    use daw_plugin_host::{ClapWrapper, EditorVisibility};

    /// Both hints are process-wide, so any test that pushes an event or arms a
    /// flush raises one for every test running beside it. Every test below that
    /// pushes, arms, or drives a tick takes this first, which serialises against
    /// the other hint users and starts from a clean slate, so a hint left raised
    /// by whichever test ran before cannot stand in for the one this test is
    /// about.
    fn hint_guard() -> std::sync::MutexGuard<'static, ()> {
        crate::host::hint_test_support::guard()
    }

    #[derive(Default)]
    struct RecordingEventSink {
        events: Mutex<Vec<(String, serde_json::Value)>>,
    }

    impl RecordingEventSink {
        fn events(&self) -> Vec<(String, serde_json::Value)> {
            self.events.lock().expect("event log").clone()
        }
    }

    impl EventSink for RecordingEventSink {
        fn emit_json(&self, event: &str, payload: serde_json::Value) {
            self.events
                .lock()
                .expect("event log")
                .push((event.to_string(), payload));
        }
    }

    fn fixture_wrapper() -> ClapWrapper {
        ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), false)
    }

    /// Raise `clap_host_params.request_flush` on a fixture exactly as a plugin
    /// does from inside its own callback — flag recorded, process-wide hint set,
    /// no channel touched.
    fn asking_for_a_flush(wrapper: ClapWrapper) -> ClapWrapper {
        wrapper
            .engine_owned_command_fixture_host_state()
            .request_parameters_flush();
        wrapper
    }

    /// The `(width, height)` host-window moves a fixture recorded, in order.
    type WindowSizes = Arc<Mutex<Vec<(u32, u32)>>>;

    /// One fixture whose plugin raised `clap_host_gui.request_resize` exactly as
    /// a plugin does from its own callback — size slot recorded, process-wide
    /// hint set, channel untouched — with every host-window move recorded into
    /// the returned log.
    fn wrapper_with_resize_asked(size: (u32, u32)) -> (ClapWrapper, WindowSizes) {
        let mut wrapper = fixture_wrapper();
        let applied: WindowSizes = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&applied);
        // No host-request wake: the window alone admits the ask, as it does on
        // an instance loaded before the engine ran.
        wrapper.set_editor_window_resizer(Arc::new(move |width, height| {
            sink.lock().expect("resize log").push((width, height));
        }));
        wrapper
            .engine_owned_command_fixture_host_state()
            .request_editor_resize(size.0, size.1);
        (wrapper, applied)
    }

    /// One engine-owned instance in a real map, with its own parameter queue
    /// reachable the way the drain reaches it. Returns the map, the queue, and
    /// the runtime, so a test can push edits or take the instance out of service.
    fn instance_map(
        wrapper: ClapWrapper,
    ) -> (
        EnginePlugins,
        Arc<PluginParameterEventQueue>,
        Arc<SharedHostedPlugin>,
    ) {
        let queue = wrapper.parameter_event_queue();
        let runtime = Arc::new(SharedHostedPlugin::new(wrapper.into()));
        let mut map = HashMap::new();
        map.insert(
            "inst-1".to_string(),
            EnginePluginInstanceData {
                engine_plugin_id: 11,
                runtime: Arc::clone(&runtime),
                name: "Drain Fixture".to_string(),
                parameters: Vec::new(),
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                parameter_events: Some(Arc::clone(&queue)),
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );

        (Arc::new(Mutex::new(map)), queue, runtime)
    }

    #[test]
    fn vst3_readonly_carry_crosses_a_meter_only_tick_without_extra_ipc() {
        use crate::commands::plugins::{inspect_fresh_vst3_on_ui_thread, PluginStateRestore};
        use crate::host::hosted_reload::{
            HostedPluginDocument, HostedReloadReceipt, HostedVst3Stream,
        };
        use crate::host::native_bridge::HostedPluginSlot;
        use crate::host::plugin_host_requests::registered_ui_thread_guard;
        use crate::host::ui_thread::{UiThread, UiThreadTask};
        use crate::state::AppState;
        use daw_engine::plugin_slot::NativePlugin;
        use daw_plugin_host::vst3_wrapper::native_vst3_command_fixture;
        use daw_plugin_host::HostedRuntime;
        use std::sync::mpsc;

        let _hint = hint_guard();
        let ui = Arc::new(DedicatedUiWindowHost::start());
        let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
        let state = Arc::new(AppState::default());
        let document = HostedPluginDocument {
            window_id: "window".into(),
            document_id: "current".into(),
        };
        state
            .set_hosted_plugin_document(Some(document.clone()))
            .unwrap();
        let (tx, rx) = mpsc::channel();
        ui.run_on_ui_thread(&UiThreadTask::new(move || {
            let (wrapper, fixture) = native_vst3_command_fixture(0.2);
            fixture.accept_meter_setter();
            tx.send((wrapper, fixture)).unwrap();
        }))
        .unwrap();
        let (wrapper, fixture) = rx.recv().unwrap();
        let host = wrapper.host_state();
        let mut plugin: HostedRuntime = wrapper.into();
        let queue = plugin.parameter_event_queue().unwrap();
        let mut stream = HostedVst3Stream::new(
            Arc::clone(&queue),
            Arc::clone(&state.hosted_document_revision),
        )
        .unwrap();
        let (_, _, baseline) =
            inspect_fresh_vst3_on_ui_thread(&*ui, &mut plugin, stream.clone(), &document, &state)
                .unwrap()
                .unwrap();
        let baseline = baseline.expect("real VST3 UI inspection supplies the starting cut");
        let baseline_source = baseline.source_cut;
        let baseline_report = baseline.report_cut;
        let gain_id = baseline
            .parameters
            .iter()
            .find(|parameter| !parameter.is_read_only)
            .unwrap()
            .id;
        stream.install_baseline(baseline);
        let fence = Arc::clone(&stream.write_fence);
        let receipt = Arc::new(Mutex::new(HostedReloadReceipt {
            owner: document.clone(),
            adoption: None,
            is_vst3: true,
            vst3_stream: Some(stream),
        }));
        let mut owner = SharedHostedPlugin::new(plugin);
        owner.reload_receipt = Some(Arc::clone(&receipt));
        owner.vst3_write_fence = Some(fence);
        let runtime = Arc::new(owner);
        let mut map = HashMap::new();
        map.insert(
            "inst-1".to_string(),
            EnginePluginInstanceData {
                engine_plugin_id: 11,
                runtime: Arc::clone(&runtime),
                name: "VST3 fixture".into(),
                parameters: Vec::new(),
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                parameter_events: Some(Arc::clone(&queue)),
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );
        let instances = Arc::clone(&state.engine_plugins);
        *instances.lock().unwrap() = map;
        let mut slot = HostedPluginSlot::new(Arc::clone(&runtime));
        let mut left = [1.0; 16];
        let mut right = [1.0; 16];
        fixture.report_read_only_meter(0.25);
        slot.process_audio(&mut left, &mut right, 16);
        let sink = RecordingEventSink::default();
        let mut open = OpenGestures::new();
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        assert!(sink.events().is_empty(), "meter-only coverage sends no IPC");
        let (carried_source, carried_report) = {
            let receipt = receipt.lock().unwrap();
            let coverage = receipt
                .vst3_stream
                .as_ref()
                .unwrap()
                .readonly_coverage
                .as_ref()
                .expect("the accepted meter advances private coverage");
            (coverage.source_through, coverage.report_through)
        };
        assert_eq!(carried_source, baseline_source);
        assert!(carried_report.0 > baseline_report.0 && carried_report.1 == baseline_report.1);
        let successor_has_no_coverage = {
            let receipt = receipt.lock().unwrap();
            receipt
                .vst3_stream
                .as_ref()
                .unwrap()
                .successor()
                .unwrap()
                .readonly_coverage
                .is_none()
        };
        assert!(successor_has_no_coverage);
        let (tx, rx) = mpsc::channel();
        ui.run_on_ui_thread(&UiThreadTask::new(move || {
            fixture.perform_editor_gesture(0.75);
            tx.send(fixture).unwrap();
        }))
        .unwrap();
        let fixture = rx.recv().unwrap();
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        let packets = sink.events();
        assert_eq!(packets.len(), 1);
        assert_eq!(packets[0].1["events"].as_array().unwrap().len(), 3);
        assert_eq!(packets[0].1["vst3_capture"]["history_eligible"], false);
        let carry = &packets[0].1["vst3_capture"]["readonly_coverage"];
        assert_eq!(carry["source_from"], baseline_source.to_string());
        assert_eq!(
            carry["report_boundary"]["issued"],
            carried_report.0.to_string()
        );
        assert_eq!(carry["report_boundary"]["dropped"], carried_report.1);

        for step in 0..3 {
            match step {
                0 => host.record_gesture_begin(gain_id),
                1 => host.record_parameter_edit(gain_id, 0.8),
                _ => host.record_gesture_end(gain_id),
            }
            run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
            let packets = sink.events();
            let fragment = &packets.last().unwrap().1;
            assert!(
                fragment["vst3_capture"].get("readonly_coverage").is_some(),
                "each genuine cross-tick fragment carries the readonly report cut"
            );
        }
        let packets_before_contention = sink.events().len();
        fixture.report_read_only_meter(0.27);
        slot.process_audio(&mut left, &mut right, 16);
        assert!(take_pending_parameter_flush_signal());
        let (answered, cohorts) = flush_pending_parameters(&instances);
        assert!(answered);
        assert_eq!(cohorts.len(), 1);
        let held_receipt = receipt.lock().unwrap();
        emit_vst3_cohorts(&instances, &TickEvidence::default(), cohorts, &sink);
        drop(held_receipt);
        assert_eq!(sink.events().len(), packets_before_contention);
        host.record_gesture_begin(gain_id);
        host.record_gesture_end(gain_id);
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        assert!(sink.events().last().unwrap().1["vst3_capture"]
            .get("readonly_coverage")
            .is_none());
        assert!(receipt
            .lock()
            .unwrap()
            .vst3_stream
            .as_ref()
            .unwrap()
            .readonly_coverage
            .is_none());

        let restore = PluginStateRestore::begin(&state, "inst-1", &document).unwrap();
        let restored = restore
            .apply(&state, &fixture.state_for_gain(0.35), &document)
            .unwrap();
        assert!(restored.baseline.is_some());
        restore
            .publish(
                &state,
                "inst-1",
                &document,
                None,
                restored.ordinary_parameters.as_deref(),
                restored.baseline,
            )
            .unwrap();
        drop(restore);
        fixture.report_read_only_meter(0.28);
        slot.process_audio(&mut left, &mut right, 16);
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        assert!(receipt
            .lock()
            .unwrap()
            .vst3_stream
            .as_ref()
            .unwrap()
            .readonly_coverage
            .is_some());
        fixture.report_gain_correction(0.41);
        slot.process_audio(&mut left, &mut right, 16);
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        assert!(receipt
            .lock()
            .unwrap()
            .vst3_stream
            .as_ref()
            .unwrap()
            .readonly_coverage
            .is_none());
        let (tx, rx) = mpsc::channel();
        ui.run_on_ui_thread(&UiThreadTask::new(move || {
            fixture.perform_editor_gesture(0.8);
            tx.send(fixture).unwrap();
        }))
        .unwrap();
        let fixture = rx.recv().unwrap();
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        let packets = sink.events();
        assert!(packets.last().unwrap().1["vst3_capture"]
            .get("readonly_coverage")
            .is_none());

        let restore = PluginStateRestore::begin(&state, "inst-1", &document).unwrap();
        let restored = restore
            .apply(&state, &fixture.state_for_gain(0.35), &document)
            .unwrap();
        assert!(restored.baseline.is_some());
        restore
            .publish(
                &state,
                "inst-1",
                &document,
                None,
                restored.ordinary_parameters.as_deref(),
                restored.baseline,
            )
            .unwrap();
        drop(restore);
        fixture.report_read_only_meter(0.3);
        slot.process_audio(&mut left, &mut right, 16);
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        assert!(receipt
            .lock()
            .unwrap()
            .vst3_stream
            .as_ref()
            .unwrap()
            .readonly_coverage
            .is_some());
        for above_interval in [false, true] {
            fixture.report_read_only_meter(0.31);
            slot.process_audio(&mut left, &mut right, 16);
            take_pending_parameter_flush_signal();
            let (answered, mut cohorts) = flush_pending_parameters(&instances);
            assert!(answered && cohorts.len() == 1);
            let mut pending = cohorts.pop().unwrap();
            let previous = pending.cohort.previous_report_cut.unwrap();
            let current = pending.cohort.report_cut.unwrap();
            let target = &mut pending.cohort.targets[0];
            assert!(target.accepted && target.known_read_only);
            let actual = target.report_ordinal.unwrap();
            assert!(actual > previous.0 && actual <= current.0);
            target.report_ordinal = Some(if above_interval {
                current.0 + 1
            } else {
                previous.0
            });
            emit_vst3_cohorts(&instances, &TickEvidence::default(), vec![pending], &sink);
            assert!(receipt
                .lock()
                .unwrap()
                .vst3_stream
                .as_ref()
                .unwrap()
                .readonly_coverage
                .is_none());
            let restore = PluginStateRestore::begin(&state, "inst-1", &document).unwrap();
            let restored = restore
                .apply(&state, &fixture.state_for_gain(0.35), &document)
                .unwrap();
            assert!(restored.baseline.is_some());
            restore
                .publish(
                    &state,
                    "inst-1",
                    &document,
                    None,
                    restored.ordinary_parameters.as_deref(),
                    restored.baseline,
                )
                .unwrap();
            drop(restore);
            fixture.report_read_only_meter(0.32);
            slot.process_audio(&mut left, &mut right, 16);
            run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
            assert!(receipt
                .lock()
                .unwrap()
                .vst3_stream
                .as_ref()
                .unwrap()
                .readonly_coverage
                .is_some());
        }
        let witness = runtime
            .with_control(Duration::from_secs(2), |plugin| {
                Ok::<_, std::convert::Infallible>(plugin.vst3_controller_report_witness())
            })
            .unwrap()
            .unwrap();
        let dropped_before = witness.cut().unwrap().1;
        fixture.report_distinct_parameters(128);
        slot.process_audio(&mut left, &mut right, 16);
        let dropped_after = witness.cut().unwrap().1;
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        assert!(
            dropped_after > dropped_before,
            "the real bounded VST3 output path refused reports"
        );
        assert!(receipt
            .lock()
            .unwrap()
            .vst3_stream
            .as_ref()
            .unwrap()
            .readonly_coverage
            .is_none());
        drop(slot);
        instances.lock().unwrap().remove("inst-1");
        let runtime = Arc::try_unwrap(runtime).ok().expect("one runtime owner");
        ui.run_on_ui_thread(&UiThreadTask::new_release(move || {
            drop(runtime);
            drop(fixture);
        }))
        .unwrap();
    }

    #[test]
    fn vst3_tick_supplements_a_gesture_with_its_real_meter_flush_only() {
        use crate::host::hosted_reload::{
            HostedPluginDocument, HostedReloadReceipt, HostedVst3Stream,
        };
        use crate::host::native_bridge::HostedPluginSlot;
        use crate::host::ui_thread::{UiThread, UiThreadTask};
        use daw_engine::plugin_slot::NativePlugin;
        use daw_plugin_host::vst3_wrapper::native_vst3_command_fixture;
        use std::sync::mpsc;

        let _hint = hint_guard();
        let ui = Arc::new(DedicatedUiWindowHost::start());
        let (tx, rx) = mpsc::channel();
        ui.run_on_ui_thread(&UiThreadTask::new(move || {
            let (wrapper, fixture) = native_vst3_command_fixture(0.2);
            let parameters = wrapper.get_parameters();
            let gain = parameters
                .iter()
                .find(|parameter| !parameter.is_read_only)
                .unwrap()
                .id;
            let meter = parameters
                .iter()
                .find(|parameter| parameter.is_read_only)
                .unwrap()
                .id;
            fixture.accept_meter_setter();
            tx.send((wrapper, fixture, gain, meter)).unwrap();
        }))
        .unwrap();
        let (wrapper, fixture, gain, meter) = rx.recv().unwrap();
        let host = wrapper.host_state();
        let queue = wrapper.parameter_event_queue();
        let stream = HostedVst3Stream::new(
            Arc::clone(&queue),
            Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        )
        .unwrap();
        let fence = Arc::clone(&stream.write_fence);
        let receipt = Arc::new(Mutex::new(HostedReloadReceipt {
            owner: HostedPluginDocument {
                window_id: "window".into(),
                document_id: "old".into(),
            },
            adoption: None,
            is_vst3: true,
            vst3_stream: Some(stream),
        }));
        let mut owner = SharedHostedPlugin::new(wrapper.into());
        owner.reload_receipt = Some(Arc::clone(&receipt));
        owner.vst3_write_fence = Some(fence);
        let runtime = Arc::new(owner);
        let mut map = HashMap::new();
        map.insert(
            "inst-1".to_string(),
            EnginePluginInstanceData {
                engine_plugin_id: 11,
                runtime: Arc::clone(&runtime),
                name: "VST3 fixture".into(),
                parameters: Vec::new(),
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                parameter_events: Some(Arc::clone(&queue)),
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );
        let instances = Arc::new(Mutex::new(map));
        let mut slot = HostedPluginSlot::new(Arc::clone(&runtime));
        let mut left = [1.0; 16];
        let mut right = [1.0; 16];
        let (tx, rx) = mpsc::channel();
        ui.run_on_ui_thread(&UiThreadTask::new(move || {
            fixture.perform_editor_gesture(0.75);
            fixture.report_read_only_meter(0.25);
            tx.send(fixture).unwrap();
        }))
        .unwrap();
        let fixture = rx.recv().unwrap();
        slot.process_audio(&mut left, &mut right, 16);
        let sink = RecordingEventSink::default();
        let mut open = OpenGestures::new();
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        let first = sink.events();
        assert_eq!(first.len(), 2);
        assert_eq!(first[0].1["events"].as_array().unwrap().len(), 3);
        assert!(first[1].1["events"].as_array().unwrap().is_empty());
        assert_eq!(first[1].1["vst3_capture"]["history_eligible"], false);
        let cohort = &first[1].1["vst3_capture"]["report_cohort"];
        assert_eq!(cohort["complete"], true);
        assert_eq!(cohort["targets"].as_array().unwrap().len(), 1);
        assert_eq!(cohort["targets"][0]["param_id"], meter);
        assert_eq!(cohort["targets"][0]["known_read_only"], true);
        assert_eq!(cohort["targets"][0]["accepted"], true);
        assert_eq!(cohort["source_ordinals"].as_array().unwrap().len(), 3);

        fixture.report_read_only_meter(0.5);
        slot.process_audio(&mut left, &mut right, 16);
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        assert_eq!(sink.events().len(), 2, "a meter-only tick adds no packet");

        host.record_gesture_begin(gain);
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        assert_eq!(sink.events().len(), 3);
        host.record_gesture_end(gain);
        fixture.report_read_only_meter(0.6);
        slot.process_audio(&mut left, &mut right, 16);
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        let split = sink.events();
        assert_eq!(split.len(), 5);
        assert_eq!(split[3].1["events"][0]["kind"], "gesture_end");
        assert_eq!(
            split[4].1["vst3_capture"]["report_cohort"]["complete"],
            true
        );
        assert_eq!(
            split[4].1["vst3_capture"]["report_cohort"]["source_ordinals"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        host.record_gesture_begin(gain);
        fixture.report_gain_correction(0.41);
        slot.process_audio(&mut left, &mut right, 16);
        host.record_gesture_end(gain);
        run_tick(&instances, &CommandPlugins::default(), &mut open, &sink);
        let corrected = sink.events();
        assert_eq!(corrected.len(), 7);
        let ordinary = &corrected[5].1;
        let rows = ordinary["events"].as_array().unwrap();
        let provenance = ordinary["vst3_capture"]["events"].as_array().unwrap();
        assert_eq!(
            rows.iter()
                .map(|row| row["kind"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["gesture_begin", "gesture_end", "value"]
        );
        assert_eq!(provenance[2]["source"], "processor");
        assert_eq!(rows[2]["value"], 0.41);
        let begin_ordinal = provenance[0]["ordinal"]
            .as_str()
            .unwrap()
            .parse::<usize>()
            .unwrap();
        let end_ordinal = provenance[1]["ordinal"]
            .as_str()
            .unwrap()
            .parse::<usize>()
            .unwrap();
        let correction_ordinal = provenance[2]["ordinal"]
            .as_str()
            .unwrap()
            .parse::<usize>()
            .unwrap();
        assert!(begin_ordinal < correction_ordinal && correction_ordinal < end_ordinal);
        let cohort = &corrected[6].1["vst3_capture"]["report_cohort"];
        assert_eq!(cohort["complete"], true);
        assert_eq!(cohort["targets"][0]["param_id"], gain);
        assert_eq!(
            cohort["targets"][0]["report_ordinal"],
            provenance[2]["report_ordinal"]
        );
        assert_eq!(cohort["source_ordinals"].as_array().unwrap().len(), 3);

        host.record_gesture_begin(gain);
        host.record_gesture_end(gain);
        fixture.report_read_only_meter(0.7);
        slot.process_audio(&mut left, &mut right, 16);
        let mut owner_tick = TickEvidence::default();
        drain_targets_with_evidence(
            queues_to_drain(&instances),
            &mut open,
            &sink,
            &mut owner_tick,
        );
        let selected = selected_vst3_owner(&runtime).unwrap();
        let visit = runtime.try_control_visit().unwrap();
        let (cohort, witness) = visit
            .with_seam(FLUSH_CONTROL_TIMEOUT, |plugin| {
                plugin.flush_parameters_off_audio_thread();
                Ok::<_, std::convert::Infallible>((
                    plugin.take_vst3_controller_cohort(),
                    plugin.vst3_controller_report_witness(),
                ))
            })
            .unwrap();
        let cohort = cohort.unwrap();
        let witness = witness.unwrap();
        drop(visit);
        assert!(cohort.complete && !owner_tick.streams[0].ordinals.is_empty());
        let (selected_receipt, selected_owner, selected_stream, selected_queue) = selected;
        {
            let mut changed = receipt.lock().unwrap();
            let successor = changed.vst3_stream.as_ref().unwrap().successor().unwrap();
            changed.owner.document_id = "new".into();
            changed.vst3_stream = Some(successor);
        }
        let before_stale = sink.events().len();
        emit_vst3_cohorts(
            &instances,
            &owner_tick,
            vec![PendingCohort {
                instance_id: "inst-1".into(),
                runtime: Arc::clone(&runtime),
                receipt: selected_receipt,
                owner: selected_owner,
                stream_id: selected_stream,
                queue: selected_queue,
                cohort,
                witness,
            }],
            &sink,
        );
        assert_eq!(
            sink.events().len(),
            before_stale,
            "an adopted owner cannot receive the previous cohort"
        );
        let foreign_queue =
            daw_plugin_host::vst3_host::Vst3HostState::default().parameter_event_queue();
        receipt.lock().unwrap().vst3_stream = HostedVst3Stream::new(
            foreign_queue,
            Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        );
        fixture.report_gain_correction(0.33);
        slot.process_audio(&mut left, &mut right, 16);
        let (answered, mismatched) = flush_pending_parameters(&instances);
        assert!(answered && mismatched.is_empty());
        assert_eq!(
            fixture.controller_gain(),
            0.33,
            "ordinary forwarding survives a mismatched receipt queue"
        );
        let held_receipt = receipt.lock().unwrap();
        fixture.report_gain_correction(0.34);
        slot.process_audio(&mut left, &mut right, 16);
        let (answered, contended) = flush_pending_parameters(&instances);
        drop(held_receipt);
        assert!(answered && contended.is_empty());
        assert_eq!(
            fixture.controller_gain(),
            0.34,
            "ordinary forwarding does not wait for the receipt"
        );
        take_pending_parameter_events_signal();
        take_pending_parameter_flush_signal();

        drop(slot);
        instances.lock().unwrap().remove("inst-1");
        let runtime = Arc::try_unwrap(runtime).ok().expect("one runtime owner");
        ui.run_on_ui_thread(&UiThreadTask::new_release(move || {
            drop(runtime);
            drop(fixture);
        }))
        .unwrap();
    }

    #[test]
    fn vst3_tick_evidence_orders_real_host_correction_without_reordering_events() {
        use crate::host::hosted_reload::{
            HostedPluginDocument, HostedReloadReceipt, HostedVst3Stream,
        };
        use daw_plugin_host::vst3_host::Vst3HostState;

        let (host, mut producer) = Vst3HostState::with_processor_producer();
        let queue = host.parameter_event_queue();
        let receipt = Arc::new(Mutex::new(HostedReloadReceipt {
            owner: HostedPluginDocument {
                window_id: "window".into(),
                document_id: "old".into(),
            },
            adoption: None,
            is_vst3: true,
            vst3_stream: HostedVst3Stream::new(
                Arc::clone(&queue),
                Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            ),
        }));
        let (instances, _, _) = instance_map(fixture_wrapper());
        let mut owner = SharedHostedPlugin::new(fixture_wrapper().into());
        owner.reload_receipt = Some(receipt);
        {
            let mut map = instances.lock().unwrap();
            let instance = map.get_mut("inst-1").unwrap();
            instance.runtime = Arc::new(owner);
            instance.parameter_events = Some(Arc::clone(&queue));
        }
        host.record_gesture_begin(4);
        host.record_processor_output(4, 0.41, true, &mut producer);
        host.record_gesture_end(4);
        let sink = RecordingEventSink::default();
        let mut tick = TickEvidence::default();
        drain_targets_with_evidence(
            queues_to_drain(&instances),
            &mut OpenGestures::new(),
            &sink,
            &mut tick,
        );
        let packets = sink.events();
        let events = packets[0].1["events"].as_array().unwrap();
        assert_eq!(
            events
                .iter()
                .map(|event| event["kind"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["gesture_begin", "gesture_end", "value"]
        );
        let source = packets[0].1["vst3_capture"]["events"].as_array().unwrap();
        let ordinals = source
            .iter()
            .map(|event| event["ordinal"].as_str().unwrap().parse::<usize>().unwrap())
            .collect::<Vec<_>>();
        assert!(ordinals[0] < ordinals[2] && ordinals[2] < ordinals[1]);
        assert_eq!(source[2]["report_ordinal"], "1");
        assert_eq!(tick.streams.len(), 1);
        assert!(!tick.streams[0].invalid);
        assert_eq!(
            tick.streams[0].ordinals,
            vec![ordinals[0], ordinals[2], ordinals[1]]
        );

        let mut updates = [daw_plugin_host::HostParameterUpdate::default(); 64];
        host.drain_controller_updates(&mut updates);
        for id in 0..64 {
            host.record_processor_output(id, 0.2, false, &mut producer);
        }
        host.record_gesture_begin(1000);
        host.record_processor_output(1000, 0.4, true, &mut producer);
        host.record_gesture_end(1000);
        let mut refused_tick = TickEvidence::default();
        drain_targets_with_evidence(
            queues_to_drain(&instances),
            &mut OpenGestures::new(),
            &sink,
            &mut refused_tick,
        );
        assert!(
            refused_tick.streams[0].invalid,
            "an open target with no report reservation is not certifiable"
        );

        let other = Vst3HostState::default();
        other.record_gesture_begin(5);
        other.record_gesture_end(5);
        let mut batch = other.parameter_event_queue().drain_vst3().unwrap();
        batch.events[0].report_boundary = None;
        let paired = pair_vst3_gestures(&mut HashSet::new(), batch.events, 0);
        let mut missing_boundary = TickEvidence::default();
        missing_boundary.observe("instance", "stream", HashSet::new(), &paired, true);
        assert!(missing_boundary.streams[0].invalid);
    }

    #[test]
    fn vst3_drain_selects_adopted_owner_before_consuming_the_queue() {
        use crate::host::hosted_reload::{
            HostedPluginDocument, HostedReloadReceipt, HostedVst3Stream,
        };
        use daw_plugin_host::vst3_host::Vst3HostState;

        let host = Vst3HostState::default();
        let queue = host.parameter_event_queue();
        let receipt = Arc::new(Mutex::new(HostedReloadReceipt {
            owner: HostedPluginDocument {
                window_id: "window".into(),
                document_id: "old".into(),
            },
            adoption: None,
            is_vst3: true,
            vst3_stream: HostedVst3Stream::new(
                Arc::clone(&queue),
                Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            ),
        }));
        let (instances, _, _) = instance_map(fixture_wrapper());
        let mut runtime = SharedHostedPlugin::new(fixture_wrapper().into());
        runtime.reload_receipt = Some(Arc::clone(&receipt));
        {
            let mut map = instances.lock().unwrap();
            let instance = map.get_mut("inst-1").unwrap();
            instance.runtime = Arc::new(runtime);
            instance.parameter_events = Some(Arc::clone(&queue));
        }
        host.record_parameter_edit(4, 0.2);
        let targets = queues_to_drain(&instances);
        assert_eq!(targets.len(), 1);
        let mut owner = receipt.lock().unwrap();
        let sink = Arc::new(RecordingEventSink::default());
        owner.owner.document_id = "new".into();
        owner.vst3_stream = HostedVst3Stream::new(
            Arc::clone(&queue),
            Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        );
        let expected_stream = owner.vst3_stream.as_ref().unwrap().id.clone();
        host.record_parameter_edit(4, 0.9);
        drop(owner);
        drain_targets(targets, &mut OpenGestures::new(), &*sink);
        let observed = sink.events();
        assert_eq!(observed.len(), 1);
        let payload = &observed[0].1;
        assert_eq!(payload["vst3_capture"]["stream_id"], expected_stream);
        assert_eq!(payload["vst3_capture"]["history_eligible"], false);
        assert_eq!(payload["events"].as_array().unwrap().len(), 1);
        assert_eq!(payload["events"][0]["value"], 0.9);

        let mut open = OpenGestures::new();
        host.record_gesture_begin(4);
        host.record_gesture_begin(4);
        host.record_gesture_end(4);
        drain_once(&instances, &mut open, &*sink);
        let observed = sink.events();
        let malformed = &observed[1].1;
        assert_eq!(malformed["vst3_capture"]["capture_complete"], false);
        assert_eq!(malformed["events"].as_array().unwrap().len(), 2);
        host.record_gesture_end(4);
        drain_once(&instances, &mut open, &*sink);
        let observed = sink.events();
        let omitted = &observed[2].1;
        assert_eq!(omitted["vst3_capture"]["capture_complete"], false);
        assert!(omitted["events"].as_array().unwrap().is_empty());

        host.record_gesture_begin(6);
        drain_once(&instances, &mut open, &*sink);
        for _ in 0..daw_plugin_host::PARAMETER_EVENT_CAPACITY {
            host.record_parameter_edit(10, 0.4);
        }
        host.record_gesture_end(6);
        drain_once(&instances, &mut open, &*sink);
        let observed = sink.events();
        let loss = &observed[4].1;
        assert_eq!(loss["vst3_capture"]["capture_complete"], false);
        assert_eq!(
            loss["events"].as_array().unwrap().last().unwrap()["kind"],
            "gesture_end"
        );
        assert_eq!(
            loss["vst3_capture"]["events"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["synthetic"],
            true
        );
        drain_once(&instances, &mut open, &*sink);
        assert_eq!(sink.events().len(), 5);

        queue.exhaust_vst3_clock_for_fixture();
        host.record_parameter_edit(4, 0.99);
        host.record_gesture_begin(5);
        host.record_gesture_end(5);
        drain_once(&instances, &mut open, &*sink);
        let observed = sink.events();
        let terminal = &observed[5].1;
        assert_eq!(terminal["vst3_capture"]["stream_id"], expected_stream);
        assert_eq!(terminal["vst3_capture"]["history_eligible"], false);
        assert_eq!(terminal["events"][0]["value"], 0.99);
        assert_eq!(terminal["events"].as_array().unwrap().len(), 3);
        assert!(terminal["vst3_capture"]["events"][0]["ordinal"].is_null());

        let replacement = Vst3HostState::default();
        let other_queue = replacement.parameter_event_queue();
        replacement.record_parameter_edit(4, 0.6);
        instances
            .lock()
            .unwrap()
            .get_mut("inst-1")
            .unwrap()
            .parameter_events = Some(Arc::clone(&other_queue));
        drain_once(&instances, &mut open, &*sink);
        assert_eq!(sink.events().len(), 6);
        assert!(other_queue.has_pending());
    }

    fn tick(engine_plugins: &EnginePlugins, sink: &RecordingEventSink) {
        run_tick(
            engine_plugins,
            &CommandPlugins::default(),
            &mut OpenGestures::new(),
            sink,
        );
    }

    #[test]
    fn replaced_owner_at_ui_landing_wakes_the_replacement_without_flushing_old() {
        use crate::host::plugin_host_requests::registered_ui_thread_guard;
        use crate::host::ui_thread::{UiThread, UiThreadError, UiThreadTask};
        use std::sync::atomic::Ordering;

        struct ReplacingUi {
            instances: EnginePlugins,
            replacement: Mutex<Option<EnginePluginInstanceData>>,
        }
        impl UiThread for ReplacingUi {
            fn is_ui_thread(&self) -> bool {
                false
            }
            fn run_on_ui_thread_within(
                &self,
                task: &Arc<UiThreadTask>,
                _: Duration,
            ) -> Result<(), UiThreadError> {
                if let Some(record) = self.replacement.lock().unwrap().take() {
                    self.instances
                        .lock()
                        .unwrap()
                        .insert("inst-1".into(), record);
                }
                task.run();
                Ok(())
            }
        }
        let _guard = hint_guard();
        *INACTIVE_FLUSH_LAST.lock().unwrap() = None;
        INACTIVE_FLUSH_RETRY.lock().unwrap().clear();
        let mut original = fixture_wrapper();
        let old = original.install_engine_owned_flush_witness();
        original.deactivate_engine_owned_command_fixture();
        old[4].store(1, Ordering::Release);
        original.request_engine_owned_flush_witness();
        let (instances, _, _old_runtime) = instance_map(original);
        let mut replacement = fixture_wrapper();
        let new = replacement.install_engine_owned_flush_witness();
        replacement.deactivate_engine_owned_command_fixture();
        new[4].store(2, Ordering::Release);
        replacement.request_engine_owned_flush_witness();
        let (replacement_map, _, _) = instance_map(replacement);
        let record = replacement_map.lock().unwrap().remove("inst-1").unwrap();
        let ui = Arc::new(ReplacingUi {
            instances: Arc::clone(&instances),
            replacement: Mutex::new(Some(record)),
        });
        let _registered = registered_ui_thread_guard(Some(ui as Arc<dyn UiThread>));
        let sink = RecordingEventSink::default();

        tick(&instances, &sink);
        assert_eq!(old[0].load(Ordering::Acquire), 0);
        assert_eq!(new[0].load(Ordering::Acquire), 0);
        assert_eq!(new[4].load(Ordering::Acquire), 2);
        assert!(sink.events().is_empty());
        tick(&instances, &sink);
        assert_eq!(old[0].load(Ordering::Acquire), 0);
        assert_eq!(new[0].load(Ordering::Acquire), 1);
        assert_eq!(sink.events().len(), 1);
        assert_eq!(sink.events()[0].1["events"][0]["value"], 0.25);
    }

    #[test]
    fn withdrawn_flush_does_not_run_late_or_delay_replacement() {
        use crate::host::plugin_host_requests::{registered_ui_thread_guard, use_ui_thread};
        use crate::host::ui_thread::{PostedUiThread, UiThread, UiThreadError, UiThreadTask};
        use std::sync::atomic::Ordering;

        struct UnpumpedUi(PostedUiThread);
        impl UiThread for UnpumpedUi {
            fn is_ui_thread(&self) -> bool {
                false
            }
            fn run_on_ui_thread_within(
                &self,
                task: &Arc<UiThreadTask>,
                deadline: Duration,
            ) -> Result<(), UiThreadError> {
                self.0.post_and_wait_within(task, deadline, || Ok(()))
            }
        }
        let _guard = hint_guard();
        *INACTIVE_FLUSH_LAST.lock().unwrap() = None;
        INACTIVE_FLUSH_RETRY.lock().unwrap().clear();
        let parked = Arc::new(UnpumpedUi(PostedUiThread::new(Duration::from_secs(1))));
        let _registered =
            registered_ui_thread_guard(Some(Arc::clone(&parked) as Arc<dyn UiThread>));
        let mut original = fixture_wrapper();
        let old = original.install_engine_owned_flush_witness();
        original.deactivate_engine_owned_command_fixture();
        old[4].store(1, Ordering::Release);
        original.request_engine_owned_flush_witness();
        let (instances, _, old_runtime) = instance_map(original);
        let sink = RecordingEventSink::default();
        tick(&instances, &sink);
        assert_eq!(old[0].load(Ordering::Acquire), 0);
        assert_eq!(old[4].load(Ordering::Acquire), 1);

        let mut replacement = fixture_wrapper();
        let new = replacement.install_engine_owned_flush_witness();
        replacement.deactivate_engine_owned_command_fixture();
        new[4].store(2, Ordering::Release);
        replacement.request_engine_owned_flush_witness();
        let (replacement_map, _, _) = instance_map(replacement);
        let record = replacement_map.lock().unwrap().remove("inst-1").unwrap();
        instances.lock().unwrap().insert("inst-1".into(), record);
        let ui = Arc::new(DedicatedUiWindowHost::start());
        use_ui_thread(ui as Arc<dyn UiThread>);
        parked.0.drain();
        assert_eq!(old[0].load(Ordering::Acquire), 0);
        tick(&instances, &sink);
        assert_eq!(new[0].load(Ordering::Acquire), 1);
        assert_eq!(old[0].load(Ordering::Acquire), 0);
        assert_eq!(sink.events().len(), 1);
        assert_eq!(sink.events()[0].1["events"][0]["value"], 0.25);
        drop(old_runtime);
    }

    #[test]
    fn active_service_ends_an_old_inactive_retry_episode() {
        use crate::host::plugin_host_requests::{registered_ui_thread_guard, use_ui_thread};
        use crate::host::ui_thread::UiThread;
        use daw_plugin_host::HostedRuntime;
        use std::sync::atomic::Ordering;

        let _guard = hint_guard();
        *INACTIVE_FLUSH_LAST.lock().unwrap() = None;
        INACTIVE_FLUSH_RETRY.lock().unwrap().clear();
        let _registered = registered_ui_thread_guard(None);
        let mut wrapper = fixture_wrapper();
        let observations = wrapper.install_engine_owned_flush_witness();
        wrapper.deactivate_engine_owned_command_fixture();
        observations[4].store(1, Ordering::Release);
        wrapper.request_engine_owned_flush_witness();
        let (instances, _, runtime) = instance_map(wrapper);
        let sink = RecordingEventSink::default();
        tick(&instances, &sink);
        assert_eq!(observations[0].load(Ordering::Acquire), 0);
        {
            let mut retries = INACTIVE_FLUSH_RETRY.lock().unwrap();
            assert_eq!(retries.len(), 1);
            retries[0].1 = Instant::now() + Duration::from_secs(60);
        }
        runtime
            .with_control(Duration::from_secs(2), |plugin| {
                let HostedRuntime::Clap(wrapper) = plugin else {
                    panic!("expected CLAP")
                };
                assert!(wrapper.activate_engine_owned_flush_witness());
                Ok::<_, String>(())
            })
            .unwrap();
        tick(&instances, &sink);
        assert_eq!(observations[0].load(Ordering::Acquire), 1);
        assert_eq!(sink.events().len(), 1);
        observations[4].store(2, Ordering::Release);
        runtime
            .with_control(Duration::from_secs(2), |plugin| {
                let HostedRuntime::Clap(wrapper) = plugin else {
                    panic!("expected CLAP")
                };
                wrapper.deactivate_engine_owned_command_fixture();
                wrapper.request_engine_owned_flush_witness();
                Ok::<_, String>(())
            })
            .unwrap();
        use_ui_thread(Arc::new(DedicatedUiWindowHost::start()) as Arc<dyn UiThread>);
        tick(&instances, &sink);
        assert_eq!(observations[0].load(Ordering::Acquire), 2);
        assert_eq!(sink.events().len(), 2);
        assert_eq!(sink.events()[1].1["events"][0]["value"], 0.25);
        tick(&instances, &sink);
        assert_eq!(observations[0].load(Ordering::Acquire), 2);
        assert_eq!(sink.events().len(), 2);
    }

    #[test]
    fn inactive_flush_waits_for_a_registered_ui_and_retries_once() {
        use crate::host::plugin_host_requests::{registered_ui_thread_guard, use_ui_thread};
        use crate::host::ui_thread::UiThread;
        use std::sync::atomic::Ordering;

        let _guard = hint_guard();
        *INACTIVE_FLUSH_LAST.lock().unwrap() = None;
        INACTIVE_FLUSH_RETRY.lock().unwrap().clear();
        let _registered = registered_ui_thread_guard(None);
        let mut wrapper = fixture_wrapper();
        let observations = wrapper.install_engine_owned_flush_witness();
        wrapper.deactivate_engine_owned_command_fixture();
        observations[4].store(2, Ordering::Release);
        wrapper.request_engine_owned_flush_witness();
        let (instances, _, _) = instance_map(wrapper);
        let sink = RecordingEventSink::default();

        tick(&instances, &sink);
        assert_eq!(observations[0].load(Ordering::Acquire), 0);
        assert_eq!(observations[4].load(Ordering::Acquire), 2);
        assert!(sink.events().is_empty());
        let ui = Arc::new(DedicatedUiWindowHost::start());
        use_ui_thread(ui as Arc<dyn UiThread>);
        std::thread::sleep(INACTIVE_FLUSH_RETRY_DELAY + Duration::from_millis(10));
        tick(&instances, &sink);
        assert_eq!(observations[0].load(Ordering::Acquire), 1);
        assert_eq!(observations[4].load(Ordering::Acquire), 0);
        assert_eq!(sink.events().len(), 1);
        tick(&instances, &sink);
        assert_eq!(observations[0].load(Ordering::Acquire), 1);
        assert_eq!(sink.events().len(), 1);
    }

    #[test]
    fn repeated_inactive_requester_does_not_starve_another_owner() {
        use crate::host::plugin_host_requests::registered_ui_thread_guard;
        use crate::host::ui_thread::UiThread;
        use daw_plugin_host::HostedRuntime;
        use std::sync::atomic::Ordering;

        let _guard = hint_guard();
        *INACTIVE_FLUSH_LAST.lock().unwrap() = None;
        INACTIVE_FLUSH_RETRY.lock().unwrap().clear();
        let ui = Arc::new(DedicatedUiWindowHost::start());
        let _registered = registered_ui_thread_guard(Some(ui as Arc<dyn UiThread>));
        let mut first = fixture_wrapper();
        let first_observations = first.install_engine_owned_flush_witness();
        first.deactivate_engine_owned_command_fixture();
        first_observations[4].store(1, Ordering::Release);
        first.request_engine_owned_flush_witness();
        let (instances, _, first_runtime) = instance_map(first);
        let mut second = fixture_wrapper();
        let second_observations = second.install_engine_owned_flush_witness();
        second.deactivate_engine_owned_command_fixture();
        second_observations[4].store(2, Ordering::Release);
        second.request_engine_owned_flush_witness();
        let (second_map, _, _) = instance_map(second);
        let second_record = second_map.lock().unwrap().remove("inst-1").unwrap();
        instances
            .lock()
            .unwrap()
            .insert("inst-2".into(), second_record);
        let sink = RecordingEventSink::default();

        tick(&instances, &sink);
        assert_eq!(first_observations[0].load(Ordering::Acquire), 1);
        assert_eq!(second_observations[0].load(Ordering::Acquire), 0);
        first_observations[4].store(1, Ordering::Release);
        first_runtime
            .with_control(Duration::from_secs(2), |plugin| {
                let HostedRuntime::Clap(wrapper) = plugin else {
                    panic!("expected CLAP")
                };
                wrapper.request_engine_owned_flush_witness();
                Ok::<_, String>(())
            })
            .unwrap();
        tick(&instances, &sink);
        assert_eq!(first_observations[0].load(Ordering::Acquire), 1);
        assert_eq!(second_observations[0].load(Ordering::Acquire), 1);
        assert_eq!(sink.events().len(), 2);
    }

    #[test]
    fn failed_ui_reactivation_flushes_once_on_the_registered_ui() {
        use crate::commands::plugins::{
            register_runtime_with_engine, RegisteredPlugin, VettedRegistryEntry,
        };
        use crate::host::latency_watcher::sweep_registered_for_test;
        use crate::host::plugin_host_requests::registered_ui_thread_guard;
        use crate::host::ui_thread::{call_on_ui_thread, UiThread};
        use crate::state::AppState;
        use daw_plugin_host::{HostedPluginRuntime, HostedRuntime};
        use std::sync::atomic::Ordering;

        let _hint_guard = hint_guard();
        let ui = Arc::new(DedicatedUiWindowHost::start());
        let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
        let (engine, mut audio) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let state = Arc::new(AppState::default());
        *state.engine.lock().unwrap() = Some(engine);
        let (wrapper, observations) = call_on_ui_thread(ui.as_ref(), || {
            ClapWrapper::mark_engine_owned_flush_witness_thread(7);
            let mut wrapper = fixture_wrapper();
            let observations = wrapper.install_engine_owned_flush_witness();
            assert!(wrapper.activate_engine_owned_flush_witness());
            (wrapper, observations)
        })
        .unwrap();
        assert_eq!(observations[5].load(Ordering::Acquire), 1);
        assert_eq!(observations[6].load(Ordering::Acquire), 7);
        let runtime = HostedRuntime::from(wrapper);
        let processing = runtime.processing_gate();
        let registration = register_runtime_with_engine(
            state.engine.lock().unwrap().as_mut().unwrap(),
            &state,
            "inst-1",
            runtime,
            RegisteredPlugin {
                name: "Drain Fixture",
                parameters: &[],
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                latency_frames: 0,
                load_resolution: &VettedRegistryEntry::fixture(),
                reload_receipt: None,
                loading_document: None,
            },
        )
        .unwrap_or_else(|_| panic!("fixture registers"));
        audio.render(64).unwrap();
        let runtime = Arc::clone(&registration.runtime);
        std::thread::spawn(move || {
            runtime
                .with_control(Duration::from_secs(2), |plugin| {
                    let HostedRuntime::Clap(wrapper) = plugin else {
                        panic!("expected CLAP")
                    };
                    wrapper.restart_engine_owned_flush_witness();
                    Ok::<_, String>(())
                })
                .unwrap()
        })
        .join()
        .unwrap();
        let sink = Arc::new(RecordingEventSink::default());
        let sweep_state = Arc::clone(&state);
        let sweep_sink = Arc::clone(&sink);
        std::thread::spawn(move || {
            sweep_registered_for_test(
                &sweep_state.engine_plugins,
                &sweep_state.engine,
                sweep_sink.as_ref(),
            )
        })
        .join()
        .unwrap();
        assert_eq!(observations[5].load(Ordering::Acquire), 2);
        assert_eq!(observations[6].load(Ordering::Acquire), 7);
        assert!(!processing.is_processing());
        let runtime = Arc::clone(&registration.runtime);
        observations[4].store(2, Ordering::Release);
        std::thread::spawn(move || {
            runtime
                .with_control(Duration::from_secs(2), |plugin| {
                    let HostedRuntime::Clap(wrapper) = plugin else {
                        panic!("expected CLAP")
                    };
                    assert!(!wrapper.is_activated());
                    wrapper.request_engine_owned_flush_witness();
                    Ok::<_, String>(())
                })
                .unwrap()
        })
        .join()
        .unwrap();
        let events = Arc::clone(&state.engine_plugins);
        let tick_sink = Arc::clone(&sink);
        let worker_id = std::thread::spawn(move || {
            ClapWrapper::mark_engine_owned_flush_witness_thread(2);
            run_tick(
                &events,
                &CommandPlugins::default(),
                &mut OpenGestures::new(),
                tick_sink.as_ref(),
            );
            std::thread::current().id()
        })
        .join()
        .unwrap();
        let emitted = sink.events();
        eprintln!("inactive witness: ui={:?}, worker={worker_id:?}, activations={}, activation_label={}, flush={}, flush_label={}, events={emitted:?}", ui.thread_id, observations[5].load(Ordering::Acquire), observations[6].load(Ordering::Acquire), observations[0].load(Ordering::Acquire), observations[1].load(Ordering::Acquire));
        assert_ne!(worker_id, ui.thread_id);
        assert_eq!(observations[0].load(Ordering::Acquire), 1);
        assert_eq!(observations[1].load(Ordering::Acquire), 7);
        assert_eq!(
            emitted
                .iter()
                .filter(|(event, _)| event == PLUGIN_PARAMETER_EVENTS_EVENT)
                .count(),
            1
        );
        assert!(emitted
            .iter()
            .any(|(event, payload)| event == PLUGIN_PARAMETER_EVENTS_EVENT
                && payload["events"][0]["value"] == 0.25));
    }

    /// The whole point of the thread: an edit the plugin made on its own reaches
    /// the renderer without anyone asking for it.
    #[test]
    fn a_tick_publishes_the_edit_the_plugin_pushed() {
        let _guard = hint_guard();
        let (engine_plugins, queue, _runtime) = instance_map(fixture_wrapper());
        let sink = RecordingEventSink::default();

        assert!(queue.push(PluginParameterEvent::value(3, 0.25)));
        tick(&engine_plugins, &sink);

        assert_eq!(
            sink.events(),
            vec![(
                PLUGIN_PARAMETER_EVENTS_EVENT.to_string(),
                serde_json::json!({
                    "instance_id": "inst-1",
                    "events": [{ "param_id": 3, "kind": "value", "value": 0.25 }],
                }),
            )]
        );
    }

    /// The hint is what keeps an idle session free: without the gate every tick
    /// would take the instance map sixty times a second for nothing.
    #[test]
    fn a_tick_with_no_hint_raised_takes_nothing_and_publishes_nothing() {
        let _guard = hint_guard();
        let (engine_plugins, queue, _runtime) = instance_map(fixture_wrapper());
        let sink = RecordingEventSink::default();

        assert!(queue.push(PluginParameterEvent::value(3, 0.25)));
        take_pending_parameter_events_signal();
        tick(&engine_plugins, &sink);

        assert_eq!(
            sink.events(),
            Vec::new(),
            "a tick that found no hint must not have drained the queue behind it"
        );
    }

    /// `request_flush` is an ask from a plugin outside the audio thread, and
    /// nothing else answers it: the request watcher never hears about it, so a
    /// tick that skipped the flush leg would leave the plugin's changes inside it
    /// for good.
    #[test]
    fn a_tick_answers_the_flush_a_plugin_asked_for_and_publishes_what_it_handed_over() {
        let _guard = hint_guard();
        let (engine_plugins, queue, _runtime) = instance_map(asking_for_a_flush(fixture_wrapper()));
        let sink = RecordingEventSink::default();

        // What the plugin handed over. Staged directly because the fixture has no
        // `params` extension of its own to emit through.
        assert!(queue.push(PluginParameterEvent::value(5, 0.75)));
        take_pending_parameter_events_signal();

        tick(&engine_plugins, &sink);

        assert_eq!(
            sink.events(),
            vec![(
                PLUGIN_PARAMETER_EVENTS_EVENT.to_string(),
                serde_json::json!({
                    "instance_id": "inst-1",
                    "events": [{ "param_id": 5, "kind": "value", "value": 0.75 }],
                }),
            )]
        );
    }

    /// The gate an instance's control commands serialize on is held for as long
    /// as the command holding it runs, and `open_gui` or `set_state` on a large
    /// preset is unbounded third-party code. A flush leg that queued on it would
    /// park this thread — and with it every other plugin's knob feed — for that
    /// whole duration.
    ///
    /// The tick runs on its own thread here so a leg that parks fails the test
    /// rather than hanging the suite.
    #[test]
    fn a_tick_skips_an_instance_whose_control_gate_is_held_and_asks_again_later() {
        let _guard = hint_guard();
        let (engine_plugins, queue, runtime) = instance_map(asking_for_a_flush(fixture_wrapper()));
        let sink = Arc::new(RecordingEventSink::default());

        assert!(queue.push(PluginParameterEvent::value(5, 0.75)));
        take_pending_parameter_events_signal();

        let (holding, gate_taken) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            runtime
                .with_control(Duration::from_secs(5), |_plugin| {
                    holding.send(()).expect("the test is still listening");
                    released.recv().expect("the test releases the gate");
                    Ok::<_, String>(())
                })
                .expect("a live fixture accepts control");
        });
        gate_taken
            .recv_timeout(Duration::from_secs(2))
            .expect("the holder takes the gate");

        let (finished, ticked) = std::sync::mpsc::channel();
        let ticking_plugins = Arc::clone(&engine_plugins);
        let ticking_sink = Arc::clone(&sink);
        std::thread::spawn(move || {
            run_tick(
                &ticking_plugins,
                &CommandPlugins::default(),
                &mut OpenGestures::new(),
                ticking_sink.as_ref(),
            );
            let _ = finished.send(());
        });

        ticked
            .recv_timeout(Duration::from_secs(2))
            .expect("the tick must not queue on a control gate another caller holds");
        assert_eq!(
            sink.events(),
            Vec::new(),
            "an instance the flush could not get into has handed nothing over"
        );
        assert!(
            take_pending_parameter_flush_signal(),
            "a live instance the flush skipped must be asked again on the next tick"
        );

        release.send(()).expect("the holder is still waiting");
        holder.join().expect("the holder thread finishes");
    }

    /// An instance mid-unload refuses public control, and the flush leg has to
    /// survive that: the plugin is going away, and the tick serves every other
    /// instance and the knob drain behind it.
    #[test]
    fn a_flush_for_an_unloading_instance_is_dropped_rather_than_fatal() {
        let _guard = hint_guard();
        let (engine_plugins, queue, runtime) = instance_map(asking_for_a_flush(fixture_wrapper()));
        let sink = RecordingEventSink::default();

        assert!(queue.push(PluginParameterEvent::value(5, 0.75)));
        take_pending_parameter_events_signal();
        runtime.begin_unload();

        tick(&engine_plugins, &sink);

        assert_eq!(
            sink.events(),
            Vec::new(),
            "an instance that refuses public control cannot have been flushed"
        );
        assert!(
            !take_pending_parameter_flush_signal(),
            "an instance that is never coming back must not have the hint raised for it again"
        );
    }

    /// `gui.request_resize` is the other ask a plugin may raise from any thread,
    /// and the tick is the only thing that answers it now the channel is gone: a
    /// tick that skipped this leg would leave the recorded size inside the
    /// instance for good. Delivered exactly once — the apply takes the slot.
    #[test]
    fn a_tick_applies_the_editor_resize_the_plugin_asked_for_exactly_once() {
        let _guard = hint_guard();
        let (wrapper, applied) = wrapper_with_resize_asked((1024, 768));
        let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
        let sink = RecordingEventSink::default();

        tick(&engine_plugins, &sink);

        assert_eq!(
            applied.lock().expect("resize log").as_slice(),
            [(1024, 768)],
            "the window moves to the size the plugin named"
        );
        assert_eq!(
            sink.events(),
            Vec::new(),
            "the answer to a resize is the window changing size; nothing is emitted"
        );
        assert!(
            !take_pending_editor_resize_signal(),
            "a tick that found the hint consumes it, and an applied ask raises it for nothing"
        );

        tick(&engine_plugins, &sink);

        assert_eq!(
            applied.lock().expect("resize log").as_slice(),
            [(1024, 768)],
            "one ask moves the window once, not on every later tick"
        );
    }

    /// The hint is what keeps an idle session free: without the gate every tick
    /// would take every instance's control seam sixty times a second.
    #[test]
    fn a_tick_with_no_resize_hint_applies_nothing() {
        let _guard = hint_guard();
        let (wrapper, applied) = wrapper_with_resize_asked((640, 480));
        let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
        take_pending_editor_resize_signal();
        let sink = RecordingEventSink::default();

        tick(&engine_plugins, &sink);

        assert!(
            applied.lock().expect("resize log").is_empty(),
            "a tick that found no hint must not have applied the size behind it"
        );
    }

    /// Coalescing, pinned: the slot holds one size, so a burst of asks leaves
    /// the newest standing and one apply carries it. The channel this replaced
    /// collapsed the same way — every queued follow-up read the slot at drain
    /// time — so the consumer sees exactly what it always saw: the last size,
    /// applied once.
    #[test]
    fn a_burst_of_resize_asks_applies_the_newest_size_once() {
        let _guard = hint_guard();
        let (wrapper, applied) = wrapper_with_resize_asked((640, 480));
        wrapper
            .engine_owned_command_fixture_host_state()
            .request_editor_resize(1280, 720);
        let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
        let sink = RecordingEventSink::default();

        tick(&engine_plugins, &sink);

        assert_eq!(
            applied.lock().expect("resize log").as_slice(),
            [(1280, 720)],
            "the newest size is the one applied, and it is applied once"
        );
    }

    /// An instance mid-unload refuses public control, and the resize leg has to
    /// survive that: the plugin is going away, and the tick serves every other
    /// instance and the knob drain behind it.
    #[test]
    fn a_resize_for_an_unloading_instance_is_dropped_rather_than_fatal() {
        let _guard = hint_guard();
        let (wrapper, applied) = wrapper_with_resize_asked((1024, 768));
        let (engine_plugins, _queue, runtime) = instance_map(wrapper);
        runtime.begin_unload();
        let sink = RecordingEventSink::default();

        tick(&engine_plugins, &sink);

        assert!(
            applied.lock().expect("resize log").is_empty(),
            "an instance that refuses public control cannot have been resized"
        );
        assert!(
            !take_pending_editor_resize_signal(),
            "an instance that is never coming back must not have the hint raised for it again"
        );
    }

    /// The gate an instance's control commands serialize on is held for as long
    /// as the command holding it runs, and `open_gui` or `set_state` on a large
    /// preset is unbounded third-party code. A resize leg that queued on it
    /// would park this thread — and with it every other plugin's knob feed — for
    /// that whole duration.
    ///
    /// The tick runs on its own thread here so a leg that parks fails the test
    /// rather than hanging the suite.
    #[test]
    fn a_tick_skips_a_resize_for_an_instance_whose_control_gate_is_held_and_asks_again_later() {
        let _guard = hint_guard();
        let (wrapper, applied) = wrapper_with_resize_asked((1024, 768));
        let (engine_plugins, _queue, runtime) = instance_map(wrapper);
        let sink = Arc::new(RecordingEventSink::default());

        let (holding, gate_taken) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            runtime
                .with_control(Duration::from_secs(5), |_plugin| {
                    holding.send(()).expect("the test is still listening");
                    released.recv().expect("the test releases the gate");
                    Ok::<_, String>(())
                })
                .expect("a live fixture accepts control");
        });
        gate_taken
            .recv_timeout(Duration::from_secs(2))
            .expect("the holder takes the gate");

        let (finished, ticked) = std::sync::mpsc::channel();
        let ticking_plugins = Arc::clone(&engine_plugins);
        let ticking_sink = Arc::clone(&sink);
        std::thread::spawn(move || {
            run_tick(
                &ticking_plugins,
                &CommandPlugins::default(),
                &mut OpenGestures::new(),
                ticking_sink.as_ref(),
            );
            let _ = finished.send(());
        });

        ticked
            .recv_timeout(Duration::from_secs(2))
            .expect("the tick must not queue on a control gate another caller holds");
        assert!(
            applied.lock().expect("resize log").is_empty(),
            "an instance the resize could not get into has not been resized"
        );
        assert!(
            take_pending_editor_resize_signal(),
            "a live instance the resize skipped must be asked again on the next tick"
        );

        release.send(()).expect("the holder is still waiting");
        holder.join().expect("the holder thread finishes");
    }

    /// The tail hint reaches the renderer through this tick and no other path:
    /// `clap_host_tail.changed` runs on the audio thread, so no watcher can
    /// block on it. A tick that skipped the leg would leave every session
    /// compensating the tail the plugin reported at load.
    #[test]
    fn a_tick_publishes_the_tail_a_plugin_flagged() {
        let _guard = hint_guard();
        let wrapper = fixture_wrapper();
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_tail_dirty();
        let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
        let sink = RecordingEventSink::default();

        tick(&engine_plugins, &sink);

        let events = sink.events();
        assert_eq!(events.len(), 1, "one flagged instance publishes one event");
        let (name, mut payload) = events.into_iter().next().expect("one event");
        assert_eq!(name, crate::host::tail_watcher::PLUGIN_TAIL_CHANGED_EVENT);
        // The sequence is process-wide, so only that it is a taken, positive
        // number is fixed; its order is pinned where it is taken.
        let sequence = payload
            .as_object_mut()
            .and_then(|fields| fields.remove("sequence"))
            .and_then(|sequence| sequence.as_u64());
        assert!(
            sequence.is_some_and(|sequence| sequence >= 1),
            "the event must carry the sequence the frontend orders it by"
        );
        assert_eq!(
            payload,
            serde_json::json!({ "instance_id": "inst-1", "tail_samples": 0 })
        );
    }

    /// The sequence orders the event against a read of the same instance only if
    /// it is taken once the instance's control path is ours: a number taken while
    /// the tick still waits for the audio thread's seam is older than a read that
    /// got in first. The test holds the seam, takes a marker while the tick waits,
    /// and releases it, so the event's number has to come after the marker.
    #[test]
    fn a_tail_event_takes_its_sequence_once_the_control_path_is_reached() {
        let _guard = hint_guard();
        let wrapper = fixture_wrapper();
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_tail_dirty();
        let (engine_plugins, _queue, runtime) = instance_map(wrapper);
        let sink = Arc::new(RecordingEventSink::default());
        let seam = runtime
            .try_claim_control()
            .expect("an idle fixture's access seam is free");

        let ticking_sink = Arc::clone(&sink);
        let (started, ticking_started) = std::sync::mpsc::channel();
        let ticker = std::thread::spawn(move || {
            started.send(()).expect("the test is listening");
            // A deadline only the release below can beat, so a slow machine
            // cannot end the wait before the test has taken its marker.
            publish_pending_tail_changes_within(
                Duration::from_secs(10),
                &engine_plugins,
                ticking_sink.as_ref(),
            );
        });
        ticking_started
            .recv_timeout(Duration::from_secs(2))
            .expect("the ticker starts");
        // Let the ticker reach the seam wait. A stall that delays it past the
        // marker can only make this test pass vacuously (the event then takes its
        // sequence after the marker either way); it can never make it fail.
        std::thread::sleep(Duration::from_millis(50));
        let marker = crate::host::tail_watcher::next_tail_sequence();
        drop(seam);
        ticker.join().expect("the tick finishes");

        let events = sink.events();
        let sequence = events
            .iter()
            .find(|(name, _)| name == crate::host::tail_watcher::PLUGIN_TAIL_CHANGED_EVENT)
            .and_then(|(_, payload)| payload["sequence"].as_u64())
            .expect("the flagged tail was published with a sequence");
        assert!(
            sequence > marker,
            "the event's sequence {sequence} was taken before the control path was reached ({marker} came later)"
        );
    }

    /// A refused start is latched on the audio thread, which can name no
    /// instance, so this tick is the only path that carries it to the renderer.
    #[test]
    fn a_tick_publishes_the_service_change_a_plugin_latched() {
        let _guard = hint_guard();
        let mut wrapper = fixture_wrapper();
        wrapper.latch_engine_owned_command_fixture_processing_start_refusal();
        let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
        let sink = RecordingEventSink::default();

        tick(&engine_plugins, &sink);

        assert_eq!(
            sink.events(),
            vec![(
                crate::host::service_watcher::PLUGIN_SERVICE_CHANGED_EVENT.to_string(),
                serde_json::json!({
                    "instance_id": "inst-1",
                    "out_of_service_reason":
                        "it refused to start processing; its blocks pass through unprocessed",
                }),
            )]
        );
    }

    /// A tail is re-read once, when the plugin says it moved. Without the hint
    /// gate this leg would take every instance's control seam sixty times a
    /// second, which is the seam the audio thread is bypassed for.
    #[test]
    fn a_tick_with_no_tail_hint_raised_reads_no_tail() {
        let _guard = hint_guard();
        let wrapper = fixture_wrapper();
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_tail_dirty();
        let (engine_plugins, _queue, _runtime) = instance_map(wrapper);
        let sink = RecordingEventSink::default();

        take_pending_tail_change_signal();
        tick(&engine_plugins, &sink);

        assert_eq!(
            sink.events(),
            Vec::new(),
            "a tick that found no tail hint must not have visited the instances behind it"
        );
    }

    /// Read one instance's refusal-reported flag back through the seam the
    /// production visit uses, so the assertion sees what that visit left behind.
    fn refusal_reported(runtime: &SharedHostedPlugin) -> bool {
        runtime
            .with_control(Duration::from_secs(2), |plugin| match plugin {
                daw_plugin_host::HostedRuntime::Clap(wrapper) => {
                    Ok(wrapper.engine_owned_command_fixture_refusal_reported())
                }
                _ => Err("the fixture is a CLAP backend".to_string()),
            })
            .expect("a live fixture accepts control")
    }

    /// A plugin that fails a process call takes its slot out of service, and the
    /// audio thread that saw it may not print. This tick is the only recurring
    /// visit that reads the latch, so without this leg a plugin failing every
    /// block would run a whole session with nothing in the log.
    #[test]
    fn a_tick_reports_the_process_failure_the_audio_thread_latched() {
        let _guard = hint_guard();
        let mut wrapper = fixture_wrapper();
        wrapper.latch_engine_owned_command_fixture_process_refusal();
        let (engine_plugins, _queue, runtime) = instance_map(wrapper);
        let sink = RecordingEventSink::default();

        assert!(
            !refusal_reported(&runtime),
            "the audio thread records the failure and reports nothing itself"
        );

        tick(&engine_plugins, &sink);

        assert!(
            refusal_reported(&runtime),
            "the tick that found the hint must have said the failure out loud"
        );
    }

    /// The report needs no latency change to reach a human, and a session where
    /// no plugin ever flags one is the ordinary session.
    #[test]
    fn a_tick_with_no_failure_hint_raised_visits_nothing() {
        let _guard = hint_guard();
        let mut wrapper = fixture_wrapper();
        wrapper.latch_engine_owned_command_fixture_process_refusal();
        let (engine_plugins, _queue, runtime) = instance_map(wrapper);
        let sink = RecordingEventSink::default();

        take_pending_process_refusal_signal();
        tick(&engine_plugins, &sink);

        assert!(
            !refusal_reported(&runtime),
            "a tick that found no hint must not have taken the instances' control seams"
        );
    }

    fn paired(events: Vec<PluginParameterEvent>, dropped: u32) -> PairedParameterEvents {
        PairedParameterEvents { events, dropped }
    }

    #[test]
    fn a_value_edit_becomes_a_payload_carrying_the_parameter_and_its_setting() {
        assert_eq!(
            parameter_events_payload(
                "inst-1",
                paired(vec![PluginParameterEvent::value(3, 0.25)], 0)
            ),
            Some(PluginParameterEvents {
                instance_id: "inst-1".to_string(),
                events: vec![PluginParameterEventDto {
                    param_id: 3,
                    kind: PluginParameterEventKindDto::Value,
                    value: Some(0.25),
                }],
            })
        );
    }

    /// Every tick that finds the signal raised visits every instance, and all
    /// but one of them have nothing. An empty event would be a re-render the
    /// renderer was given no reason for.
    #[test]
    fn an_instance_with_nothing_drained_emits_nothing() {
        assert_eq!(
            parameter_events_payload("inst-1", paired(Vec::new(), 0)),
            None
        );
    }

    /// The boundaries have to reach the renderer with the values between them,
    /// or a recorder cannot tell one held ride from a run of separate nudges.
    #[test]
    fn a_bracketed_ride_reaches_the_renderer_whole_and_in_order() {
        let payload = parameter_events_payload(
            "inst-1",
            paired(
                vec![
                    PluginParameterEvent::gesture_begin(4),
                    PluginParameterEvent::value(4, 0.6),
                    PluginParameterEvent::gesture_end(4),
                ],
                0,
            ),
        )
        .expect("a bracketed ride is worth publishing");

        assert_eq!(
            payload.events,
            vec![
                PluginParameterEventDto {
                    param_id: 4,
                    kind: PluginParameterEventKindDto::GestureBegin,
                    value: None,
                },
                PluginParameterEventDto {
                    param_id: 4,
                    kind: PluginParameterEventKindDto::Value,
                    value: Some(0.6),
                },
                PluginParameterEventDto {
                    param_id: 4,
                    kind: PluginParameterEventKindDto::GestureEnd,
                    value: None,
                },
            ]
        );
    }

    /// A gesture boundary is not a setting. Publishing `0.0` on one would have a
    /// recorder write a point at zero the moment the user took hold.
    #[test]
    fn a_gesture_boundary_carries_no_value_on_the_wire() {
        let json = serde_json::to_string(&PluginParameterEvents {
            instance_id: "inst-7".to_string(),
            events: vec![PluginParameterEventDto {
                param_id: 2,
                kind: PluginParameterEventKindDto::GestureBegin,
                value: None,
            }],
        })
        .expect("payload serialises");

        assert_eq!(
            json,
            r#"{"instance_id":"inst-7","events":[{"param_id":2,"kind":"gesture_begin"}]}"#
        );
    }

    #[test]
    fn the_payload_serialises_with_the_snake_case_wire_names_the_frontend_reads() {
        let json = serde_json::to_string(&PluginParameterEvents {
            instance_id: "inst-7".to_string(),
            events: vec![PluginParameterEventDto {
                param_id: 2,
                kind: PluginParameterEventKindDto::Value,
                value: Some(0.5),
            }],
        })
        .expect("payload serialises");

        assert_eq!(
            json,
            r#"{"instance_id":"inst-7","events":[{"param_id":2,"kind":"value","value":0.5}]}"#
        );
    }

    /// A drop still publishes what survived. The alternative — withholding the
    /// batch — turns a gap in a ride into a control frozen at its old value.
    #[test]
    fn a_lossy_batch_still_publishes_the_events_it_kept() {
        let payload = parameter_events_payload(
            "inst-1",
            paired(vec![PluginParameterEvent::value(1, 0.5)], 4),
        );

        assert!(payload.is_some());
    }

    /// A gesture opens in one block and closes in a later one. Without the
    /// carried-over set the second drain would see a close with no open and drop
    /// it, leaving the renderer's lane held in write mode for good.
    #[test]
    fn a_gesture_that_spans_two_drains_closes_on_the_second() {
        let _guard = hint_guard();
        let queue = PluginParameterEventQueue::default();
        let mut open = HashSet::new();

        queue.push(PluginParameterEvent::gesture_begin(9));
        let first = drain_instance(&queue, &mut open);
        queue.push(PluginParameterEvent::gesture_end(9));
        let second = drain_instance(&queue, &mut open);

        assert_eq!(first.events, vec![PluginParameterEvent::gesture_begin(9)]);
        assert_eq!(
            second.events,
            vec![PluginParameterEvent::gesture_end(9)],
            "the close must survive the drain boundary its open fell on the other side of"
        );
        assert!(open.is_empty());
    }

    /// Loss is exactly the case where the host can no longer vouch for a
    /// gesture, and an unreleased touch holds an automation lane in write mode
    /// forever. The drain closes what it cannot account for.
    #[test]
    fn a_lossy_drain_closes_the_gesture_it_can_no_longer_vouch_for() {
        let _guard = hint_guard();
        let queue = PluginParameterEventQueue::with_capacity(1);
        let mut open = HashSet::new();

        assert!(queue.push(PluginParameterEvent::gesture_begin(9)));
        assert!(!queue.push(PluginParameterEvent::value(9, 0.5)));

        let batch = drain_instance(&queue, &mut open);

        assert_eq!(batch.dropped, 1);
        assert_eq!(
            batch.events,
            vec![
                PluginParameterEvent::gesture_begin(9),
                PluginParameterEvent::gesture_end(9),
            ]
        );
        assert!(open.is_empty());
    }

    /// A plugin that reports its editor destroyed from its own thread is
    /// answered on the next tick, and on the editor window's own thread: the
    /// `gui.destroy` acknowledgement and the window's teardown both run where
    /// the shell drains its editor work, never on the drain thread itself.
    #[test]
    fn a_tick_acknowledges_an_editor_the_plugin_destroyed_on_its_windows_thread() {
        let _guard = hint_guard();
        let shell = DedicatedUiWindowHost::start();
        let mut wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), true);
        assert!(wrapper.set_plugin_host_request_notifier(Box::new(|_| {})));
        let editor_calls = wrapper
            .engine_owned_command_fixture_gui_threads()
            .expect("a fixture logs its editor calls");
        let window: Arc<dyn PluginEditorWindow> = Arc::from(
            shell
                .create_editor_window("plugin-editor-inst-1", "Drain Fixture", "inst-1")
                .expect("the shell opens a window"),
        );
        wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));
        wrapper.set_editor_window(editor_window_host(&window));
        wrapper
            .open_gui(std::ptr::null_mut())
            .expect("the fixture opens its editor");
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_editor_closed(true);
        let (engine_plugins, _queue, runtime) = instance_map(wrapper);

        tick(&engine_plugins, &RecordingEventSink::default());

        assert_eq!(
            editor_calls.lock().expect("editor call log").last(),
            Some(&shell.thread_id),
            "the acknowledgement must run on the window's thread"
        );
        assert_eq!(shell.window_calls(), vec![("destroy", shell.thread_id)]);
        let reopened = runtime.try_with_control(Duration::from_secs(1), |plugin| {
            plugin
                .open_gui(std::ptr::null_mut())
                .map_err(|error| error.to_string())
        });
        assert!(
            reopened.is_ok(),
            "the acknowledged session leaves room for a new editor: {reopened:?}"
        );
    }

    /// A window whose thread refuses its first hop, as a shell mid-teardown does,
    /// and carries every later one out.
    struct WindowRefusingItsFirstHop {
        inner: Arc<dyn PluginEditorWindow>,
        refused: AtomicBool,
    }

    impl PluginEditorWindow for WindowRefusingItsFirstHop {
        fn native_handle_ptr(
            &self,
        ) -> Result<*mut std::ffi::c_void, crate::host::plugin_window::PluginWindowError> {
            self.inner.native_handle_ptr()
        }

        fn set_size(&self, width: u32, height: u32) {
            self.inner.set_size(width, height);
        }

        fn set_resizable(&self, resizable: bool) {
            self.inner.set_resizable(resizable);
        }

        fn set_aspect_ratio(&self, aspect_ratio: Option<f64>) {
            self.inner.set_aspect_ratio(aspect_ratio);
        }

        fn show_and_focus(&self) {
            self.inner.show_and_focus();
        }

        fn destroy(&self) {
            self.inner.destroy();
        }

        fn show(&self) {
            self.inner.show();
        }

        fn hide(&self) {
            self.inner.hide();
        }

        fn run_on_ui_thread(&self, work: Box<dyn FnOnce() + Send>) -> Result<(), String> {
            if !self.refused.swap(true, Ordering::SeqCst) {
                return Err("the shell's thread is not taking work".to_string());
            }
            self.inner.run_on_ui_thread(work)
        }
    }

    /// A hop the window's thread refused never ran, so the plugin's ask is still
    /// owed an answer: the next tick makes it, rather than leaving a dead window
    /// standing and the editor impossible to reopen.
    #[test]
    fn an_ask_whose_hop_the_window_thread_refused_is_answered_on_the_next_tick() {
        let _guard = hint_guard();
        let shell = DedicatedUiWindowHost::start();
        let mut wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), true);
        assert!(wrapper.set_plugin_host_request_notifier(Box::new(|_| {})));
        let window: Arc<dyn PluginEditorWindow> = Arc::new(WindowRefusingItsFirstHop {
            inner: Arc::from(
                shell
                    .create_editor_window("plugin-editor-inst-1", "Drain Fixture", "inst-1")
                    .expect("the shell opens a window"),
            ),
            refused: AtomicBool::new(false),
        });
        wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));
        wrapper.set_editor_window(editor_window_host(&window));
        wrapper
            .open_gui(std::ptr::null_mut())
            .expect("the fixture opens its editor");
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_editor_closed(true);
        let (engine_plugins, _queue, _runtime) = instance_map(wrapper);

        tick(&engine_plugins, &RecordingEventSink::default());

        assert_eq!(
            shell.window_calls(),
            Vec::new(),
            "a refused hop answers nothing"
        );
        assert!(
            take_pending_editor_resize_signal(),
            "the unanswered ask raises the hint again for the next tick"
        );
        daw_plugin_host::signal_pending_editor_resize();

        tick(&engine_plugins, &RecordingEventSink::default());

        assert_eq!(shell.window_calls(), vec![("destroy", shell.thread_id)]);
    }

    /// A plugin that ended its editor and asked for nothing else is answered by
    /// the acknowledgement alone: the window is torn down.
    #[test]
    fn a_closed_ask_with_no_other_asks_tears_the_editor_down() {
        let _guard = hint_guard();
        let shell = DedicatedUiWindowHost::start();
        let mut wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), true);
        assert!(wrapper.set_plugin_host_request_notifier(Box::new(|_| {})));
        let window: Arc<dyn PluginEditorWindow> = Arc::from(
            shell
                .create_editor_window("plugin-editor-inst-1", "Drain Fixture", "inst-1")
                .expect("the shell opens a window"),
        );
        wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));
        wrapper.set_editor_window(editor_window_host(&window));
        wrapper
            .open_gui(std::ptr::null_mut())
            .expect("the fixture opens its editor");
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_editor_closed(false);
        let (engine_plugins, _queue, _runtime) = instance_map(wrapper);

        tick(&engine_plugins, &RecordingEventSink::default());

        assert_eq!(shell.window_calls(), vec![("destroy", shell.thread_id)]);
    }

    /// One instance loaded before the engine ran: in the command-owned store
    /// alone, with the engine's store empty.
    fn dormant_map(wrapper: ClapWrapper) -> CommandPlugins {
        let mut map = HashMap::new();
        map.insert(
            "inst-1".to_string(),
            PluginInstanceData::dormant_fixture(wrapper.into()),
        );
        Arc::new(Mutex::new(map))
    }

    fn tick_with_dormant(command_plugins: &CommandPlugins) {
        run_tick(
            &EnginePlugins::default(),
            command_plugins,
            &mut OpenGestures::new(),
            &RecordingEventSink::default(),
        );
    }

    /// An editor opens on an instance the engine does not own yet, so the
    /// plugin's own close reaches the shell window before playback ever starts.
    #[test]
    fn a_tick_tears_down_the_editor_a_dormant_instance_reported_closed() {
        let _guard = hint_guard();
        let shell = DedicatedUiWindowHost::start();
        let mut wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), true);
        let window: Arc<dyn PluginEditorWindow> = Arc::from(
            shell
                .create_editor_window("plugin-editor-inst-1", "Drain Fixture", "inst-1")
                .expect("the shell opens a window"),
        );
        wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));
        wrapper.set_editor_window(editor_window_host(&window));
        wrapper
            .open_gui(std::ptr::null_mut())
            .expect("the fixture opens its editor");
        wrapper
            .engine_owned_command_fixture_host_state()
            .mark_editor_closed(true);
        let command_plugins = dormant_map(wrapper);

        tick_with_dormant(&command_plugins);

        assert_eq!(shell.window_calls(), vec![("destroy", shell.thread_id)]);
    }

    /// A dormant load installs no host-request wake, so the window is all that
    /// admits a plugin's hide; the tick still carries it to the shell window.
    #[test]
    fn a_tick_hides_the_editor_a_dormant_instance_asked_to_hide() {
        let _guard = hint_guard();
        let shell = DedicatedUiWindowHost::start();
        let mut wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), true);
        let window: Arc<dyn PluginEditorWindow> = Arc::from(
            shell
                .create_editor_window("plugin-editor-inst-1", "Drain Fixture", "inst-1")
                .expect("the shell opens a window"),
        );
        wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));
        wrapper.set_editor_window(editor_window_host(&window));
        wrapper
            .open_gui(std::ptr::null_mut())
            .expect("the fixture opens its editor");
        assert!(
            wrapper
                .engine_owned_command_fixture_host_state()
                .request_editor_visibility(EditorVisibility::Hide),
            "a window admits the hide with no wake installed"
        );
        let command_plugins = dormant_map(wrapper);

        tick_with_dormant(&command_plugins);

        assert_eq!(shell.window_calls(), vec![("hide", shell.thread_id)]);
    }

    #[test]
    fn a_tick_applies_the_editor_resize_a_dormant_instance_asked_for() {
        let _guard = hint_guard();
        let (wrapper, applied) = wrapper_with_resize_asked((1024, 768));
        let command_plugins = dormant_map(wrapper);

        tick_with_dormant(&command_plugins);

        assert_eq!(
            applied.lock().expect("resize log").as_slice(),
            [(1024, 768)]
        );
    }

    /// A worker may hold the command-owned store while it waits for the shell's
    /// UI thread. The tick does not queue behind it, which would hold every
    /// plugin's knob edits too; it asks again and serves the instance once the
    /// store is free.
    #[test]
    fn a_tick_that_finds_the_command_store_busy_serves_it_on_the_next_tick() {
        let _guard = hint_guard();
        let (wrapper, applied) = wrapper_with_resize_asked((800, 600));
        let command_plugins = dormant_map(wrapper);

        let held = command_plugins.lock().expect("plugins lock");
        tick_with_dormant(&command_plugins);
        drop(held);

        assert!(applied.lock().expect("resize log").is_empty());
        assert!(
            take_pending_editor_resize_signal(),
            "a busy store raises the editor hint again"
        );
        daw_plugin_host::signal_pending_editor_resize();

        tick_with_dormant(&command_plugins);

        assert_eq!(applied.lock().expect("resize log").as_slice(), [(800, 600)]);
    }
}
