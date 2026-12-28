use std::sync::atomic::{AtomicUsize, Ordering};

const VST3_WRITE_LIMIT: usize = usize::MAX / 2;

#[derive(Default)]
pub struct Vst3ValidityFence {
    issued: AtomicUsize,
    settled: AtomicUsize,
}

pub struct Vst3ValidityTurn<'a>(&'a Vst3ValidityFence);

impl Drop for Vst3ValidityTurn<'_> {
    fn drop(&mut self) {
        self.0.settled.fetch_add(1, Ordering::SeqCst);
    }
}

impl Vst3ValidityFence {
    #[cfg(any(test, feature = "engine-owned-command-fixture"))]
    pub fn terminal_fixture() -> Self {
        Self {
            issued: AtomicUsize::new(VST3_WRITE_LIMIT),
            settled: AtomicUsize::new(VST3_WRITE_LIMIT),
        }
    }

    pub fn enter(&self) -> Option<Vst3ValidityTurn<'_>> {
        if self.issued.load(Ordering::SeqCst) >= VST3_WRITE_LIMIT {
            return None;
        }
        self.issued.fetch_add(1, Ordering::SeqCst);
        Some(Vst3ValidityTurn(self))
    }

    pub fn quiescent_cut(&self) -> Option<usize> {
        // An issuance between these samples changes the second; later changes require a recheck.
        let settled = self.settled.load(Ordering::SeqCst);
        let issued = self.issued.load(Ordering::SeqCst);
        (settled == issued && issued < VST3_WRITE_LIMIT).then_some(issued)
    }
}

#[derive(Default)]
pub struct Vst3WriteFence {
    writes: Vst3ValidityFence,
    pub lifecycle: Vst3ValidityFence,
    pub transfer: Vst3ValidityFence,
}

pub type Vst3WriteTurn<'a> = Vst3ValidityTurn<'a>;

impl Vst3WriteFence {
    pub fn enter(&self) -> Option<Vst3WriteTurn<'_>> {
        self.writes.enter()
    }

    pub fn quiescent_cut(&self) -> Option<usize> {
        self.writes.quiescent_cut()
    }
}

use crate::parameter_events::PluginParameterEventQueue;
use std::sync::atomic::{AtomicU32, AtomicU64};
use std::sync::Arc;

const SLOT_EMPTY: u64 = 0;
const SLOT_WRITING: u64 = 1;
const SLOT_PENDING: u64 = 2;
const SLOT_CLAIMED: u64 = 3;
const SLOT_DONE: u64 = 4;
const SLOT_CANCELLED: u64 = 5;
const SLOT_BITS: u32 = 3;
const SLOT_MASK: u64 = (1 << SLOT_BITS) - 1;
const MAX_GENERATION: u64 = u64::MAX >> SLOT_BITS;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Vst3ReplayCuts {
    pub source: usize,
    pub write: usize,
    pub lifecycle: usize,
    pub transfer: usize,
    pub document: usize,
    pub ui: usize,
    pub roster: usize,
    pub report_issued: u64,
    pub report_dropped: u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Vst3ReplayRequest {
    pub parameter: u32,
    pub value: f64,
    pub cuts: Vst3ReplayCuts,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Vst3ReplayOutcome {
    Accepted,
    Withheld,
    Indeterminate,
}

/// One fixed slot, installed off the audio thread and shared by the exact owner.
pub struct Vst3ReplayEndpoint {
    state: AtomicU64,
    parameter: AtomicU32,
    value: AtomicU64,
    source: AtomicUsize,
    write: AtomicUsize,
    lifecycle: AtomicUsize,
    transfer: AtomicUsize,
    document: AtomicUsize,
    ui: AtomicUsize,
    roster: AtomicUsize,
    report_issued: AtomicU64,
    report_dropped: AtomicU32,
    outcome: AtomicU32,
    #[cfg(any(test, feature = "engine-owned-command-fixture"))]
    fixture_probe_armed: std::sync::atomic::AtomicBool,
    #[cfg(any(test, feature = "engine-owned-command-fixture"))]
    fixture_probe: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>,
    pub(super) fence: Arc<Vst3WriteFence>,
    pub(super) queue: Arc<PluginParameterEventQueue>,
    pub(super) document_revision: Arc<AtomicUsize>,
    pub(super) ui_revision: &'static AtomicUsize,
}

impl Vst3ReplayEndpoint {
    pub fn new(
        fence: Arc<Vst3WriteFence>,
        queue: Arc<PluginParameterEventQueue>,
        document_revision: Arc<AtomicUsize>,
        ui_revision: &'static AtomicUsize,
    ) -> Self {
        Self {
            state: AtomicU64::new(SLOT_EMPTY),
            parameter: AtomicU32::new(0),
            value: AtomicU64::new(0),
            source: AtomicUsize::new(0),
            write: AtomicUsize::new(0),
            lifecycle: AtomicUsize::new(0),
            transfer: AtomicUsize::new(0),
            document: AtomicUsize::new(0),
            ui: AtomicUsize::new(0),
            roster: AtomicUsize::new(0),
            report_issued: AtomicU64::new(0),
            report_dropped: AtomicU32::new(0),
            outcome: AtomicU32::new(0),
            #[cfg(any(test, feature = "engine-owned-command-fixture"))]
            fixture_probe_armed: std::sync::atomic::AtomicBool::new(false),
            #[cfg(any(test, feature = "engine-owned-command-fixture"))]
            fixture_probe: std::sync::Mutex::new(None),
            fence,
            queue,
            document_revision,
            ui_revision,
        }
    }

    #[cfg(any(test, feature = "engine-owned-command-fixture"))]
    #[doc(hidden)]
    pub fn interpose_before_claim(&self, hook: impl FnOnce() + Send + 'static) -> bool {
        let Ok(mut slot) = self.fixture_probe.try_lock() else {
            return false;
        };
        if slot.is_some() || self.fixture_probe_armed.load(Ordering::Acquire) {
            return false;
        }
        *slot = Some(Box::new(hook));
        self.fixture_probe_armed.store(true, Ordering::Release);
        true
    }

    #[cfg(any(test, feature = "engine-owned-command-fixture"))]
    pub(super) fn run_fixture_probe(&self) {
        if !self.fixture_probe_armed.swap(false, Ordering::AcqRel) {
            return;
        }
        let hook = self.fixture_probe.lock().unwrap().take();
        if let Some(hook) = hook {
            hook();
        }
    }

    /// Publish one request; only the owner of the empty generation can fill it.
    pub fn submit(&self, request: Vst3ReplayRequest) -> Option<u64> {
        if !request.value.is_finite() || !(0.0..=1.0).contains(&request.value) {
            return None;
        }
        let empty = self.state.load(Ordering::Acquire);
        if empty & SLOT_MASK != SLOT_EMPTY || empty >> SLOT_BITS >= MAX_GENERATION {
            return None;
        }
        let writing = empty | SLOT_WRITING;
        self.state
            .compare_exchange(empty, writing, Ordering::AcqRel, Ordering::Acquire)
            .ok()?;
        self.parameter.store(request.parameter, Ordering::Relaxed);
        self.value.store(request.value.to_bits(), Ordering::Relaxed);
        self.source.store(request.cuts.source, Ordering::Relaxed);
        self.write.store(request.cuts.write, Ordering::Relaxed);
        self.lifecycle
            .store(request.cuts.lifecycle, Ordering::Relaxed);
        self.transfer
            .store(request.cuts.transfer, Ordering::Relaxed);
        self.document
            .store(request.cuts.document, Ordering::Relaxed);
        self.ui.store(request.cuts.ui, Ordering::Relaxed);
        self.roster.store(request.cuts.roster, Ordering::Relaxed);
        self.report_issued
            .store(request.cuts.report_issued, Ordering::Relaxed);
        self.report_dropped
            .store(request.cuts.report_dropped, Ordering::Relaxed);
        self.state.store(empty | SLOT_PENDING, Ordering::Release);
        Some(empty >> SLOT_BITS)
    }

    /// Cancellation prevents application only if it claims the pending generation.
    pub fn cancel(&self, generation: u64) -> bool {
        if generation >= MAX_GENERATION {
            return false;
        }
        let base = generation << SLOT_BITS;
        self.state
            .compare_exchange(
                base | SLOT_PENDING,
                base | SLOT_CANCELLED,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }

    pub fn outcome(&self, generation: u64) -> Option<Vst3ReplayOutcome> {
        if generation >= MAX_GENERATION {
            return None;
        }
        let done = (generation << SLOT_BITS) | SLOT_DONE;
        if self.state.load(Ordering::Acquire) != done {
            return None;
        }
        let outcome = match self.outcome.load(Ordering::Relaxed) {
            1 => Some(Vst3ReplayOutcome::Accepted),
            2 => Some(Vst3ReplayOutcome::Withheld),
            3 => Some(Vst3ReplayOutcome::Indeterminate),
            _ => None,
        };
        if self.state.load(Ordering::Acquire) != done {
            return None;
        }
        outcome
    }

    /// Reuse only a completed or cancelled generation; the final generation retires the slot.
    pub fn release(&self, generation: u64) -> bool {
        if generation >= MAX_GENERATION {
            return false;
        }
        let base = generation << SLOT_BITS;
        let next = (generation + 1) << SLOT_BITS;
        [SLOT_DONE, SLOT_CANCELLED].into_iter().any(|state| {
            self.state
                .compare_exchange(base | state, next, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
        })
    }

    pub(super) fn sample(
        &self,
        report: Option<crate::parameter_events::Vst3ReportCoordinate>,
    ) -> Option<Vst3ReplayCuts> {
        fn stable(value: &AtomicUsize) -> Option<usize> {
            let value = value.load(Ordering::SeqCst);
            (value < usize::MAX - 3 && value % 2 == 0).then_some(value)
        }
        let report = report?;
        Some(Vst3ReplayCuts {
            source: self.queue.vst3_quiescent_cut()?,
            write: self.fence.quiescent_cut()?,
            lifecycle: self.fence.lifecycle.quiescent_cut()?,
            transfer: self.fence.transfer.quiescent_cut()?,
            document: stable(&self.document_revision)?,
            ui: stable(self.ui_revision)?,
            roster: self.queue.vst3_roster_revision()?,
            report_issued: report.issued,
            report_dropped: report.dropped,
        })
    }

    pub(super) fn pending(&self) -> Option<u64> {
        let state = self.state.load(Ordering::Acquire);
        (state & SLOT_MASK == SLOT_PENDING).then_some(state)
    }

    pub(super) fn claim(&self, pending: u64) -> Option<Vst3ReplayRequest> {
        if pending & SLOT_MASK != SLOT_PENDING {
            return None;
        }
        self.state
            .compare_exchange(
                pending,
                (pending & !SLOT_MASK) | SLOT_CLAIMED,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .ok()?;
        Some(Vst3ReplayRequest {
            parameter: self.parameter.load(Ordering::Relaxed),
            value: f64::from_bits(self.value.load(Ordering::Relaxed)),
            cuts: Vst3ReplayCuts {
                source: self.source.load(Ordering::Relaxed),
                write: self.write.load(Ordering::Relaxed),
                lifecycle: self.lifecycle.load(Ordering::Relaxed),
                transfer: self.transfer.load(Ordering::Relaxed),
                document: self.document.load(Ordering::Relaxed),
                ui: self.ui.load(Ordering::Relaxed),
                roster: self.roster.load(Ordering::Relaxed),
                report_issued: self.report_issued.load(Ordering::Relaxed),
                report_dropped: self.report_dropped.load(Ordering::Relaxed),
            },
        })
    }

    pub(super) fn finish(&self, pending: u64, outcome: Vst3ReplayOutcome) {
        let result = match outcome {
            Vst3ReplayOutcome::Accepted => 1,
            Vst3ReplayOutcome::Withheld => 2,
            Vst3ReplayOutcome::Indeterminate => 3,
        };
        self.outcome.store(result, Ordering::Relaxed);
        self.state
            .store((pending & !SLOT_MASK) | SLOT_DONE, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vst3_replay_generation_terminal_never_aliases_an_old_request() {
        static UI: AtomicUsize = AtomicUsize::new(0);
        let host = crate::vst3_host::Vst3HostState::default();
        let endpoint = Vst3ReplayEndpoint::new(
            Arc::new(Vst3WriteFence::default()),
            host.parameter_event_queue(),
            Arc::new(AtomicUsize::new(0)),
            &UI,
        );
        endpoint
            .state
            .store((MAX_GENERATION - 1) << SLOT_BITS, Ordering::Release);
        let request = Vst3ReplayRequest {
            parameter: 7,
            value: 0.5,
            cuts: Vst3ReplayCuts {
                source: 0,
                write: 0,
                lifecycle: 0,
                transfer: 0,
                document: 0,
                ui: 0,
                roster: 0,
                report_issued: 0,
                report_dropped: 0,
            },
        };
        let generation = endpoint.submit(request).unwrap();
        assert!(endpoint.cancel(generation));
        assert!(endpoint.release(generation));
        assert!(endpoint.submit(request).is_none());
        assert!(!endpoint.cancel(0));
        assert_eq!(endpoint.outcome(0), None);
    }
}
