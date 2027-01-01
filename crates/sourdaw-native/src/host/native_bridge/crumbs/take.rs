//! Crumbs take lifecycle state, session witnesses, and control commands.

use crate::events::EventSink;
use daw_dsp::crumbs::types::CrumbsCommand;
use daw_engine::{CaptureFirstInput, CapturePeriodObservation};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};

/// A committed take handed off by the engine in O(1).
pub struct PendingRecordingCommit {
    pub left: Vec<f32>,
    pub right: Vec<f32>,
    pub sample_rate: u32,
    pub target_pad: u8,
}

/// An emptied record-buffer pair returned by the command side for reuse.
pub type RecordBufferPair = (Vec<f32>, Vec<f32>);

pub(crate) const TAKE_PREPARING: u8 = 0;
pub(crate) const TAKE_WAITING: u8 = 1;
pub(crate) const TAKE_RECORDING: u8 = 2;
pub(crate) const TAKE_FINISHING: u8 = 3;
pub(crate) const TAKE_COMPLETED: u8 = 4;
pub(crate) const TAKE_CANCELLED: u8 = 5;
pub(crate) const TAKE_FAILED: u8 = 6;

/// Published by the slot's off-RT destructor, never by a callback before a drop.
#[derive(Default)]
pub struct CrumbsSlotLifetime {
    pub stopped: AtomicBool,
}

#[derive(Clone, Copy)]
pub struct NativeTakeReadout {
    pub revision: u64,
    pub phase: u8,
    pub first_input: Option<CaptureFirstInput>,
    pub failure: u8,
}

/// One accepted preparation. Only the slot writes its actual DSP/input witnesses.
/// Control-side original PCM remains owned here if retirement interrupts cloning.
pub struct NativeTakeSession {
    pub instance_id: String,
    pub incarnation: u64,
    pub take_id: u64,
    pub period: OnceLock<CapturePeriodObservation>,
    pub valid: AtomicBool,
    pub slot_enqueued: AtomicBool,
    pub admitted: AtomicBool,
    pub released: AtomicBool,
    pub complete: AtomicBool,
    pub cancel_requested: AtomicBool,
    pub cancel_revision: AtomicU64,
    pub rt_phase: AtomicU8,
    pub failure: AtomicU8,
    pub first_position: AtomicU64,
    pub first_frames: AtomicUsize,
    pub has_commit: AtomicBool,
    pub sample_id: AtomicU32,
    pub sample_safe: AtomicBool,
    pub original_commit: Mutex<Option<Arc<PendingRecordingCommit>>>,
    pub published: Mutex<NativeTakeReadout>,
    pub revisions: Arc<AtomicU64>,
    pub lifetime: Arc<CrumbsSlotLifetime>,
    pub events: Weak<dyn EventSink>,
    #[cfg(test)]
    pub before_materialize: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
    #[cfg(test)]
    pub publication_attempts: AtomicU64,
}

impl NativeTakeSession {
    pub fn new(
        instance_id: String,
        incarnation: u64,
        take_id: u64,
        revisions: Arc<AtomicU64>,
        lifetime: Arc<CrumbsSlotLifetime>,
        events: Weak<dyn EventSink>,
    ) -> Self {
        let revision = revisions.fetch_add(1, Ordering::Relaxed) + 1;
        Self {
            instance_id,
            incarnation,
            take_id,
            period: OnceLock::new(),
            valid: AtomicBool::new(true),
            slot_enqueued: AtomicBool::new(false),
            admitted: AtomicBool::new(false),
            released: AtomicBool::new(false),
            complete: AtomicBool::new(false),
            cancel_requested: AtomicBool::new(false),
            cancel_revision: AtomicU64::new(0),
            rt_phase: AtomicU8::new(TAKE_PREPARING),
            failure: AtomicU8::new(0),
            first_position: AtomicU64::new(0),
            first_frames: AtomicUsize::new(0),
            has_commit: AtomicBool::new(false),
            sample_id: AtomicU32::new(0),
            sample_safe: AtomicBool::new(false),
            original_commit: Mutex::new(None),
            published: Mutex::new(NativeTakeReadout {
                revision,
                phase: TAKE_PREPARING,
                first_input: None,
                failure: 0,
            }),
            revisions,
            lifetime,
            events,
            #[cfg(test)]
            before_materialize: Mutex::new(None),
            #[cfg(test)]
            publication_attempts: AtomicU64::new(0),
        }
    }

    pub fn first_input(&self) -> Option<CaptureFirstInput> {
        let frames = self.first_frames.load(Ordering::Acquire);
        (frames != 0).then(|| CaptureFirstInput {
            position_frames: self.first_position.load(Ordering::Relaxed),
            frames,
        })
    }

    /// Cancellation is separate from the slot's actual terminal/handback witness.
    pub fn invalidate(&self) {
        self.valid.store(false, Ordering::Release);
        self.cancel_requested.store(true, Ordering::Release);
        if self.cancel_revision.load(Ordering::Acquire) == 0 {
            let revision = self.revisions.fetch_add(1, Ordering::Relaxed) + 1;
            let _ = self.cancel_revision.compare_exchange(
                0,
                revision,
                Ordering::Release,
                Ordering::Relaxed,
            );
        }
    }

    pub fn readout(&self) -> NativeTakeReadout {
        let mut value = *self
            .published
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let cancelled = self.cancel_revision.load(Ordering::Acquire);
        if cancelled > value.revision {
            value.revision = cancelled;
            value.phase = TAKE_CANCELLED;
            value.first_input = self.first_input();
        }
        value
    }

    /// A bounded worker visit; copying this readout never clones PCM or emits.
    pub fn publish(&self, phase: u8, complete: bool) -> Option<NativeTakeReadout> {
        #[cfg(test)]
        self.publication_attempts.fetch_add(1, Ordering::Relaxed);
        let Ok(mut value) = self.published.try_lock() else {
            return None;
        };
        let first_input = self.first_input();
        let failure = self.failure.load(Ordering::Acquire);
        if value.phase != phase || value.first_input != first_input || value.failure != failure {
            *value = NativeTakeReadout {
                revision: self.revisions.fetch_add(1, Ordering::Relaxed) + 1,
                phase,
                first_input,
                failure,
            };
        }
        if complete {
            // Polls and listeners may rearm as soon as they observe the terminal readout.
            self.complete.store(true, Ordering::Release);
        }
        Some(*value)
    }
}

pub struct NativePreparedTake {
    pub session: Arc<NativeTakeSession>,
    pub threshold: f32,
    pub target_pad: u8,
    pub max_duration_secs: f32,
}

pub enum NativeCrumbsCommand {
    Engine(CrumbsCommand),
    PrepareTake(NativePreparedTake),
    StopTake { take_id: u64 },
}
