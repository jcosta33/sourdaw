//! The Crumbs take lifecycle: arming, stopping, reading, the capture completion
//! service, and the terminal snapshot/event. This is the single owner of take
//! invariants; the stored holder and the instance incarnation live in `state`,
//! and `attach` calls in only for the retire transition. Recording never
//! depends on attach.
//!
//! Lock order: arm_recording takes instances then engine; the completion
//! service try-locks instances then engine and drops both before materialising
//! PCM; the retired-engine finish in `retire` takes instances only, outside
//! the registry guard its caller held.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};

use crate::events::{EventSink, EventSinkExt};
use crate::host::native_bridge::{
    NativeCrumbsCommand, NativePreparedTake, NativeTakeReadout, NativeTakeSession,
    RecordBufferPair, TAKE_CANCELLED, TAKE_COMPLETED, TAKE_FAILED, TAKE_FINISHING, TAKE_RECORDING,
    TAKE_WAITING,
};
use crate::state::AppState;
use daw_dsp::crumbs::sample::SampleData;
use daw_dsp::crumbs::types::CrumbsMode;
use daw_engine::{CaptureCompletionService, CaptureServiceProgress, EngineHandle};
use serde::Serialize;

use super::state::{
    retry_one_mirror, CrumbsEngineSlot, CrumbsInstanceData, CrumbsRecordingState, CrumbsState,
    PendingSampleMirror,
};

mod retire;

static NEXT_TAKE: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct ArmRecordingResult {
    pub take_id: String,
}
#[derive(Debug, Clone, Serialize)]
pub struct CrumbsFirstInput {
    pub position_frames: String,
    pub frames: usize,
}
#[derive(Debug, Clone, Serialize)]
pub struct CrumbsRecordingSnapshot {
    pub instance_id: String,
    pub instance_incarnation: String,
    pub take_id: String,
    pub revision: String,
    pub phase: &'static str,
    pub first_input: Option<CrumbsFirstInput>,
    pub failure: Option<&'static str>,
}
fn phase_name(phase: u8) -> &'static str {
    match phase {
        TAKE_WAITING => "waiting",
        TAKE_RECORDING => "recording",
        TAKE_FINISHING => "finishing",
        TAKE_COMPLETED => "completed",
        TAKE_CANCELLED => "cancelled",
        TAKE_FAILED => "failed",
        _ => "preparing",
    }
}
fn take_snapshot(take: &NativeTakeSession) -> CrumbsRecordingSnapshot {
    snapshot_from_readout(take, take.readout())
}
fn snapshot_from_readout(
    take: &NativeTakeSession,
    state: NativeTakeReadout,
) -> CrumbsRecordingSnapshot {
    CrumbsRecordingSnapshot {
        instance_id: take.instance_id.clone(),
        instance_incarnation: take.incarnation.to_string(),
        take_id: take.take_id.to_string(),
        revision: state.revision.to_string(),
        phase: phase_name(state.phase),
        first_input: state.first_input.map(|first| CrumbsFirstInput {
            position_frames: first.position_frames.to_string(),
            frames: first.frames,
        }),
        failure: match state.failure {
            1 => Some("The native recorder refused to arm"),
            2 => Some("Native input is unavailable"),
            3 => Some("Native take admission failed"),
            _ => None,
        },
    }
}
fn emit_take(take: &NativeTakeSession) {
    if let Some(events) = take.events.upgrade() {
        events.emit("crumbs-recording-state", take_snapshot(take));
    }
}

pub async fn get_crumbs_recording_state(
    instance_id: String,
    state: &CrumbsState,
) -> Result<CrumbsRecordingSnapshot, String> {
    let (take, incarnation, revision) = {
        let instances = state
            .instances
            .lock()
            .map_err(|e| format!("Failed to lock crumbs state: {e}"))?;
        let instance = instances
            .get(&instance_id)
            .ok_or_else(|| format!("Crumbs instance '{instance_id}' not found"))?;
        (
            instance.recording().take.clone(),
            instance.recording().incarnation,
            instance.recording().revisions.load(Ordering::Acquire),
        )
    };
    Ok(match take {
        Some(take) => take_snapshot(&take),
        None => CrumbsRecordingSnapshot {
            instance_id,
            instance_incarnation: incarnation.to_string(),
            take_id: "0".into(),
            revision: revision.to_string(),
            phase: "idle",
            first_input: None,
            failure: None,
        },
    })
}

pub struct ArmRecordingRequest {
    pub instance_id: String,
    pub threshold: f32,
    pub target_pad: u8,
    pub max_duration_secs: f32,
    pub expected_incarnation: String,
}

/// Accept intent only. The slot consumes its first served block before readiness.
pub async fn arm_recording(
    request: ArmRecordingRequest,
    state: &CrumbsState,
    app_state: &AppState,
    events: Arc<dyn EventSink>,
) -> Result<ArmRecordingResult, String> {
    let ArmRecordingRequest {
        instance_id,
        threshold,
        target_pad,
        max_duration_secs,
        expected_incarnation,
    } = request;
    if !threshold.is_finite()
        || !(0.0..=1.0).contains(&threshold)
        || target_pad >= 16
        || !max_duration_secs.is_finite()
        || max_duration_secs <= 0.0
        || max_duration_secs > 60.0
    {
        return Err("Invalid native recording parameters".into());
    }
    let incarnation = expected_incarnation
        .parse::<u64>()
        .map_err(|_| "Invalid Crumbs incarnation".to_string())?;
    if incarnation == 0 || incarnation.to_string() != expected_incarnation {
        return Err("Invalid Crumbs incarnation".into());
    }
    let mut instances = state
        .instances
        .lock()
        .map_err(|e| format!("Failed to lock crumbs state: {e}"))?;
    let instance = instances
        .get_mut(&instance_id)
        .ok_or_else(|| format!("Crumbs instance '{instance_id}' not found"))?;
    if instance.recording().incarnation != incarnation {
        return Err("Crumbs incarnation mismatch".into());
    }
    if instance.recording().mode.unwrap_or_default() != CrumbsMode::Record {
        return Err("Crumbs must be in Record mode".into());
    }
    if instance
        .recording()
        .take
        .as_ref()
        .is_some_and(|take| !take.complete.load(Ordering::Acquire))
    {
        return Err("The previous native take is still finishing".into());
    }
    let incarnation = instance.recording().incarnation;
    let revisions = Arc::clone(&instance.recording().revisions);
    let CrumbsEngineSlot::Attached { plugin_id, ends } = &mut instance.engine_slot else {
        return Err("Crumbs is not attached to a native engine".into());
    };
    let plugin_id = *plugin_id;
    let take = Arc::new(NativeTakeSession::new(
        instance_id.clone(),
        incarnation,
        NEXT_TAKE.fetch_add(1, Ordering::Relaxed),
        revisions,
        Arc::clone(&ends.lifetime),
        Arc::downgrade(&events),
    ));
    let mut engine_guard = app_state
        .engine
        .lock()
        .map_err(|e| format!("Failed to lock engine: {e}"))?;
    let engine = engine_guard
        .as_mut()
        .ok_or_else(|| "Native engine is not running".to_string())?;
    engine
        .adopt_capture_completion_service(Box::new(NativeTakeCompletion {
            instances: Arc::downgrade(&state.instances),
            engine: Arc::downgrade(&app_state.engine),
            plugin_id,
            take: Arc::clone(&take),
            retired_reference: None,
            prepared: None,
            recycle: None,
            last_emitted: 0,
        }))
        .map_err(|error| error.to_string())?;
    ends.recording.take = Some(Arc::clone(&take));
    let preparation = match engine.prepare_capture_consumer_registration(plugin_id) {
        Ok(preparation) => preparation,
        Err(error) => {
            take.valid.store(false, Ordering::Release);
            take.failure.store(3, Ordering::Release);
            return Err(error.to_string());
        }
    };
    let _ = take.period.set(preparation.period().clone());
    if ends
        .command_tx
        .push_native(NativeCrumbsCommand::PrepareTake(NativePreparedTake {
            session: Arc::clone(&take),
            threshold,
            target_pad,
            max_duration_secs,
        }))
        .is_err()
    {
        take.valid.store(false, Ordering::Release);
        take.failure.store(3, Ordering::Release);
        return Err("Command queue full".into());
    }
    take.slot_enqueued.store(true, Ordering::Release);
    if let Err(error) = preparation.commit() {
        take.valid.store(false, Ordering::Release);
        take.cancel_requested.store(true, Ordering::Release);
        take.failure.store(3, Ordering::Release);
        return Err(error.to_string());
    }
    take.admitted.store(true, Ordering::Release);
    Ok(ArmRecordingResult {
        take_id: take.take_id.to_string(),
    })
}

/// Stop enqueue is token-bound. Refusal changes neither actual DSP nor its holder.
pub async fn stop_recording(
    instance_id: String,
    take_id: String,
    state: &CrumbsState,
) -> Result<(), String> {
    let take_id = take_id
        .parse::<u64>()
        .map_err(|_| "Invalid native take id".to_string())?;
    let mut instances = state
        .instances
        .lock()
        .map_err(|e| format!("Failed to lock crumbs state: {e}"))?;
    let instance = instances
        .get_mut(&instance_id)
        .ok_or_else(|| format!("Crumbs instance '{instance_id}' not found"))?;
    let take = instance
        .recording()
        .take
        .as_ref()
        .filter(|take| take.take_id == take_id)
        .ok_or_else(|| "Stale native take id".to_string())?;
    if take.complete.load(Ordering::Acquire) || take.cancel_revision.load(Ordering::Acquire) != 0 {
        return Ok(());
    }
    let CrumbsEngineSlot::Attached { ends, .. } = &mut instance.engine_slot else {
        return Err("Crumbs is not attached to a native engine".into());
    };
    ends.command_tx
        .push_native(NativeCrumbsCommand::StopTake { take_id })
        .map_err(|_| "Command queue full".to_string())
}

struct PreparedSample {
    sample: Arc<SampleData>,
    target_pad: u8,
}

struct NativeTakeCompletion {
    instances: Weak<Mutex<HashMap<String, CrumbsInstanceData>>>,
    engine: Weak<Mutex<Option<EngineHandle>>>,
    plugin_id: usize,
    take: Arc<NativeTakeSession>,
    retired_reference: Option<Arc<NativeTakeSession>>,
    prepared: Option<PreparedSample>,
    recycle: Option<RecordBufferPair>,
    last_emitted: u64,
}

impl CaptureCompletionService for NativeTakeCompletion {
    fn service(&mut self) -> CaptureServiceProgress {
        let Some(instances) = self.instances.upgrade() else {
            return self.abandoned();
        };
        if self.take.cancel_revision.load(Ordering::Acquire) != 0 {
            return CaptureServiceProgress::Complete;
        }
        if let Some(period) = self.take.period.get() {
            if period.snapshot().failure.is_some() {
                self.take.failure.store(2, Ordering::Release);
                self.take.cancel_requested.store(true, Ordering::Release);
            }
        }
        let mut stale_retirement = None;
        let original = {
            let Ok(mut instances) = instances.try_lock() else {
                return CaptureServiceProgress::Pending;
            };
            let Some(instance) = instances
                .get_mut(&self.take.instance_id)
                .filter(|instance| {
                    instance.recording().incarnation == self.take.incarnation
                        && instance
                            .recording()
                            .take
                            .as_ref()
                            .is_some_and(|take| Arc::ptr_eq(take, &self.take))
                })
            else {
                return self.abandoned();
            };
            let CrumbsEngineSlot::Attached { ends, .. } = &mut instance.engine_slot else {
                return CaptureServiceProgress::Complete;
            };
            if self.retired_reference.is_none() {
                if let Ok(retired) = ends.retired_take_rx.pop() {
                    if Arc::ptr_eq(&retired, &self.take) {
                        self.retired_reference = Some(retired);
                    } else {
                        stale_retirement = Some(retired);
                    }
                }
            }
            let Ok(mut original) = self.take.original_commit.try_lock() else {
                return CaptureServiceProgress::Pending;
            };
            if original.is_none() && !self.take.sample_safe.load(Ordering::Acquire) {
                if let Ok(commit) = ends.commit_rx.pop() {
                    let id = instance.next_sample_id;
                    instance.next_sample_id += 1;
                    self.take.sample_id.store(id, Ordering::Release);
                    *original = Some(Arc::new(commit));
                }
            }
            original.clone()
        };
        drop(stale_retirement);
        // Materialize outside every shared lock. Original ownership survives retirement.
        if self.prepared.is_none() && !self.take.sample_safe.load(Ordering::Acquire) {
            if let Some(commit) = &original {
                #[cfg(test)]
                {
                    let observer = self.take.before_materialize.lock().unwrap().take();
                    if let Some(observer) = observer {
                        observer();
                    }
                }
                self.prepared = Some(PreparedSample {
                    sample: Arc::new(SampleData::from_stereo(
                        commit.left.clone(),
                        commit.right.clone(),
                        commit.sample_rate,
                    )),
                    target_pad: commit.target_pad,
                });
            }
        }
        drop(original);
        {
            let Ok(mut instances) = instances.try_lock() else {
                return CaptureServiceProgress::Pending;
            };
            let Some(instance) = instances
                .get_mut(&self.take.instance_id)
                .filter(|instance| {
                    instance.recording().incarnation == self.take.incarnation
                        && instance
                            .recording()
                            .take
                            .as_ref()
                            .is_some_and(|take| Arc::ptr_eq(take, &self.take))
                })
            else {
                return self.abandoned();
            };
            if self.take.cancel_revision.load(Ordering::Acquire) != 0 {
                return CaptureServiceProgress::Complete;
            }
            if let Some(prepared) = self.prepared.take() {
                let id = self.take.sample_id.load(Ordering::Acquire);
                instance.samples.insert(id, Arc::clone(&prepared.sample));
                instance.pending_mirror.push(PendingSampleMirror {
                    id,
                    data: prepared.sample,
                    target_pad: Some(prepared.target_pad),
                });
                self.take.sample_safe.store(true, Ordering::Release);
            }
            retry_one_mirror(instance);
        }
        // Take original ownership off RT. No PCM is freed if another control reader holds it.
        if self.recycle.is_none() && self.take.sample_safe.load(Ordering::Acquire) {
            let original = {
                let Ok(mut stored) = self.take.original_commit.try_lock() else {
                    return CaptureServiceProgress::Pending;
                };
                stored.take()
            };
            if let Some(original) = original {
                match Arc::try_unwrap(original) {
                    Ok(mut commit) => {
                        commit.left.clear();
                        commit.right.clear();
                        self.recycle = Some((commit.left, commit.right));
                    }
                    Err(original) => {
                        let Ok(mut stored) = self.take.original_commit.try_lock() else {
                            // Only retirement can share this original. It owns its cloned Arc.
                            return CaptureServiceProgress::Pending;
                        };
                        *stored = Some(original);
                    }
                }
            }
        }
        if self.recycle.is_some() {
            let Ok(mut guard) = instances.try_lock() else {
                return CaptureServiceProgress::Pending;
            };
            if let Some(instance) = guard
                .get_mut(&self.take.instance_id)
                .filter(|i| i.recording().incarnation == self.take.incarnation)
            {
                let CrumbsEngineSlot::Attached { ends, .. } = &mut instance.engine_slot else {
                    return CaptureServiceProgress::Complete;
                };
                if ends.pending_recycle.is_none() {
                    ends.pending_recycle = self.recycle.take();
                }
                retry_one_mirror(instance);
            }
        }
        let terminal =
            self.retired_reference.is_some() || !self.take.slot_enqueued.load(Ordering::Acquire);
        let safe = !self.take.has_commit.load(Ordering::Acquire)
            || self.take.sample_safe.load(Ordering::Acquire);
        if terminal && safe && !self.take.released.load(Ordering::Acquire) {
            if self.take.admitted.load(Ordering::Acquire) {
                let Some(engine) = self.engine.upgrade() else {
                    return self.abandoned();
                };
                let Ok(guard) = instances.try_lock() else {
                    return CaptureServiceProgress::Pending;
                };
                if !guard.get(&self.take.instance_id).is_some_and(|i| {
                    i.recording().incarnation == self.take.incarnation
                        && i.recording()
                            .take
                            .as_ref()
                            .is_some_and(|take| Arc::ptr_eq(take, &self.take))
                }) {
                    return self.abandoned();
                }
                let Ok(mut engine_guard) = engine.try_lock() else {
                    return CaptureServiceProgress::Pending;
                };
                let Some(engine) = engine_guard.as_mut() else {
                    return self.abandoned();
                };
                if !self
                    .take
                    .period
                    .get()
                    .is_some_and(|period| engine.is_current_capture_period(period))
                {
                    return self.abandoned();
                }
                let refused = engine.unregister_capture_consumer(self.plugin_id).is_err();
                drop(engine_guard);
                drop(guard);
                if refused {
                    self.publish(TAKE_FINISHING, false);
                    return CaptureServiceProgress::Pending;
                }
            }
            self.take.released.store(true, Ordering::Release);
        }
        let clean = {
            let Ok(guard) = instances.try_lock() else {
                return CaptureServiceProgress::Pending;
            };
            guard.get(&self.take.instance_id).is_some_and(|i| i.pending_mirror.is_empty() && matches!(&i.engine_slot, CrumbsEngineSlot::Attached { ends, .. } if ends.pending_recycle.is_none()))
        };
        if terminal
            && safe
            && self.take.released.load(Ordering::Acquire)
            && clean
            && self.recycle.is_none()
        {
            let phase = if self.take.failure.load(Ordering::Acquire) != 0 {
                TAKE_FAILED
            } else if self.take.has_commit.load(Ordering::Acquire) {
                TAKE_COMPLETED
            } else {
                TAKE_CANCELLED
            };
            if self.publish(phase, true) {
                return CaptureServiceProgress::Complete;
            }
            return CaptureServiceProgress::Pending;
        }
        self.publish(self.take.rt_phase.load(Ordering::Acquire), false);
        CaptureServiceProgress::Pending
    }
    fn engine_stopped(&mut self) {
        self.take.invalidate();
    }
}
impl NativeTakeCompletion {
    fn publish(&mut self, phase: u8, complete: bool) -> bool {
        let Some(readout) = self.take.publish(phase, complete) else {
            return false;
        };
        if readout.revision != self.last_emitted {
            self.last_emitted = readout.revision;
            if let Some(events) = self.take.events.upgrade() {
                events.emit(
                    "crumbs-recording-state",
                    snapshot_from_readout(&self.take, readout),
                );
            }
        }
        true
    }
    fn abandoned(&mut self) -> CaptureServiceProgress {
        self.take.valid.store(false, Ordering::Release);
        self.take.cancel_requested.store(true, Ordering::Release);
        if self.take.lifetime.stopped.load(Ordering::Acquire) || self.retired_reference.is_some() {
            self.take.invalidate();
            CaptureServiceProgress::Complete
        } else {
            CaptureServiceProgress::Pending
        }
    }
}

/// Mark a take handed off by a retired engine unreachable from the panel and
/// return it for the retirement materialisation. Recording owns this
/// transition; `attach` calls it and never reaches the held session itself.
pub(super) fn take_retired_from_engine(
    recording: &CrumbsRecordingState,
) -> Option<Arc<NativeTakeSession>> {
    let take = recording.take.clone();
    if let Some(take) = &take {
        take.invalidate();
        take.complete.store(true, Ordering::Release);
    }
    take
}

pub(crate) use self::retire::finish_detached_crumbs;

// The test hook the retired-engine finish runs before materialising PCM.
// It lives with the recording owner; retire and the out-of-module tests read
// it through this crumbs-subtree visibility.
#[cfg(test)]
thread_local! { pub(super) static BEFORE_RETIRED_PCM: std::cell::RefCell<Option<Box<dyn Fn()>>> = const { std::cell::RefCell::new(None) }; }
