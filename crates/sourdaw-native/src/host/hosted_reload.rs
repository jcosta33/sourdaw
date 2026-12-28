use crate::host::plugin_host_requests::{is_registered_ui_thread, ui_registration_revision};
use crate::host::ui_thread::UiThread;
use crate::state::AppState;
use daw_plugin_host::PluginParameterEventQueue;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::RwLockReadGuard;
use std::sync::{Arc, Weak};
use uuid::{Uuid, Variant};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostedPluginDocument {
    pub window_id: String,
    pub document_id: String,
}

impl HostedPluginDocument {
    pub fn is_current(&self, state: &AppState) -> bool {
        self.guard_current(state).is_some()
    }

    pub fn guard_current<'state>(
        &self,
        state: &'state AppState,
    ) -> Option<RwLockReadGuard<'state, Option<Self>>> {
        let current = state.hosted_plugin_document.read().ok()?;
        (current.as_ref() == Some(self)).then_some(current)
    }
}

/// Identity input from the committed project device. It grants no authority
/// until it matches the retained runtime's native receipt and vetted class.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostedReloadRequest {
    pub project_id: String,
    pub device_id: String,
    pub saved_state_sha256: Option<String>,
}

impl HostedReloadRequest {
    pub fn project_id(&self) -> Option<Uuid> {
        let id = Uuid::parse_str(&self.project_id).ok()?;
        (id.hyphenated()
            .to_string()
            .eq_ignore_ascii_case(&self.project_id)
            && id.get_variant() == Variant::RFC4122
            && (1..=8).contains(&id.get_version_num()))
        .then_some(id)
    }
}

pub(crate) struct HostedReloadIdentity {
    pub project_id: Uuid,
    pub device_id: String,
    pub plugin_id: String,
    pub accepted_state_sha256: Option<String>,
}

const VST3_WRITE_LIMIT: usize = usize::MAX / 2;

pub(crate) fn hosted_document_cut(revision: &AtomicUsize) -> Option<usize> {
    let revision = revision.load(Ordering::SeqCst);
    (revision < usize::MAX - 3 && revision % 2 == 0).then_some(revision)
}

#[derive(Default)]
pub(crate) struct Vst3ValidityFence {
    issued: AtomicUsize,
    settled: AtomicUsize,
}

pub(crate) struct Vst3ValidityTurn<'a>(&'a Vst3ValidityFence);

impl Drop for Vst3ValidityTurn<'_> {
    fn drop(&mut self) {
        self.0.settled.fetch_add(1, Ordering::SeqCst);
    }
}

impl Vst3ValidityFence {
    #[cfg(test)]
    pub(crate) fn terminal_fixture() -> Self {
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
pub(crate) struct Vst3WriteFence {
    writes: Vst3ValidityFence,
    pub lifecycle: Vst3ValidityFence,
    pub transfer: Vst3ValidityFence,
}

pub(crate) type Vst3WriteTurn<'a> = Vst3ValidityTurn<'a>;

impl Vst3WriteFence {
    pub fn enter(&self) -> Option<Vst3WriteTurn<'_>> {
        self.writes.enter()
    }

    pub fn quiescent_cut(&self) -> Option<usize> {
        self.writes.quiescent_cut()
    }
}

#[derive(Clone)]
pub(crate) struct Vst3Baseline {
    pub parameters: Vec<daw_plugin_host::PluginParameter>,
    pub source_cut: usize,
    pub write_cut: usize,
    pub lifecycle_cut: usize,
    pub document_revision: Arc<AtomicUsize>,
    pub document_cut: usize,
    pub roster_revision: usize,
    pub report_cut: (u64, u32),
    pub report_witness: daw_plugin_host::vst3_host::Vst3ControllerReportWitness,
    pub ui_registration: Weak<dyn UiThread>,
    pub ui_revision: usize,
}

#[derive(Clone)]
pub(crate) struct Vst3ReadonlyCoverage {
    pub baseline: Arc<Vst3Baseline>,
    pub report_through: (u64, u32),
    pub source_through: usize,
    pub transfer_cut: usize,
}

#[derive(Clone, Copy)]
pub(crate) struct Vst3ReadonlyProof {
    pub source_from: usize,
    pub source_through: usize,
    pub report_through: (u64, u32),
    pub roster_revision: usize,
}

#[derive(Clone)]
pub(crate) struct HostedVst3Stream {
    pub id: String,
    pub floor: usize,
    pub queue: Arc<PluginParameterEventQueue>,
    pub write_fence: Arc<Vst3WriteFence>,
    baseline: Option<Arc<Vst3Baseline>>,
    pub readonly_coverage: Option<Vst3ReadonlyCoverage>,
}

impl HostedVst3Stream {
    pub fn new(queue: Arc<PluginParameterEventQueue>) -> Option<Self> {
        let floor = queue.vst3_owner_floor()?;
        Some(Self {
            id: Uuid::new_v4().to_string(),
            floor,
            queue,
            write_fence: Arc::new(Vst3WriteFence::default()),
            baseline: None,
            readonly_coverage: None,
        })
    }

    pub fn clear_baseline(&mut self) {
        self.baseline = None;
        self.readonly_coverage = None;
    }

    pub fn starting_baseline(&self) -> Option<Arc<Vst3Baseline>> {
        self.baseline.clone()
    }

    /// Reject known-stale evidence; a consumer still needs an owner-qualified control seam.
    pub fn eligible_baseline(&self) -> Option<&Vst3Baseline> {
        let baseline = self.baseline.as_deref()?;
        self.baseline_is_current(baseline).then_some(baseline)
    }

    pub(crate) fn baseline_is_current(&self, baseline: &Vst3Baseline) -> bool {
        let Some(ui) = baseline.ui_registration.upgrade() else {
            return false;
        };
        is_registered_ui_thread(&ui) == Ok(true)
            && ui_registration_revision() == Some(baseline.ui_revision)
            && self.queue.vst3_quiescent_cut() == Some(baseline.source_cut)
            && self.write_fence.quiescent_cut() == Some(baseline.write_cut)
            && self.write_fence.lifecycle.quiescent_cut() == Some(baseline.lifecycle_cut)
            && hosted_document_cut(&baseline.document_revision) == Some(baseline.document_cut)
            && self.queue.vst3_roster_revision() == Some(baseline.roster_revision)
            && baseline.report_witness.cut() == Some(baseline.report_cut)
    }

    pub fn install_baseline(&mut self, baseline: Vst3Baseline) {
        self.readonly_coverage = None;
        self.baseline = Some(Arc::new(baseline));
        if self.eligible_baseline().is_none() {
            self.baseline = None;
        }
    }

    /// Advance private readonly coverage over one actual, fully drained flush.
    pub fn advance_readonly_coverage(
        &mut self,
        cohort: &daw_plugin_host::vst3_wrapper::Vst3ControllerCohort,
        witness: &daw_plugin_host::vst3_host::Vst3ControllerReportWitness,
    ) -> bool {
        let next = (|| {
            let baseline = self.baseline.as_ref()?;
            let ui = baseline.ui_registration.upgrade()?;
            let previous = cohort.previous_report_cut?;
            let current = cohort.report_cut?;
            let source = cohort.source_cut?;
            let roster = cohort.roster_revision?;
            let targets = cohort.targets.get(..cohort.target_count)?;
            let transfer_cut = self.write_fence.transfer.quiescent_cut()?;
            let (expected, source_through) = match &self.readonly_coverage {
                Some(coverage)
                    if Arc::ptr_eq(&coverage.baseline, baseline)
                        && coverage.transfer_cut == transfer_cut =>
                {
                    (coverage.report_through, coverage.source_through)
                }
                Some(_) => return None,
                None => (baseline.report_cut, baseline.source_cut),
            };
            if !cohort.complete
                || targets.is_empty()
                || previous != expected
                || previous.1 != current.1
                || current.0 <= previous.0
                || source != source_through
                || roster != baseline.roster_revision
                || is_registered_ui_thread(&ui) != Ok(true)
                || ui_registration_revision() != Some(baseline.ui_revision)
                || self.queue.vst3_quiescent_cut() != Some(source)
                || self.queue.vst3_roster_revision() != Some(roster)
                || self.write_fence.quiescent_cut() != Some(baseline.write_cut)
                || self.write_fence.lifecycle.quiescent_cut() != Some(baseline.lifecycle_cut)
                || hosted_document_cut(&baseline.document_revision) != Some(baseline.document_cut)
                || self.write_fence.transfer.quiescent_cut() != Some(transfer_cut)
                || !baseline.report_witness.same_queue(witness)
                || witness.cut() != Some(current)
                || !targets.iter().all(|target| {
                    target.accepted
                        && target.known_read_only
                        && target
                            .report_ordinal
                            .is_some_and(|ordinal| ordinal > previous.0 && ordinal <= current.0)
                        && baseline.parameters.iter().any(|parameter| {
                            parameter.id == target.param_id && parameter.is_read_only
                        })
                })
            {
                return None;
            }
            Some(Vst3ReadonlyCoverage {
                baseline: Arc::clone(baseline),
                report_through: current,
                source_through: source,
                transfer_cut,
            })
        })();
        let accepted = next.is_some();
        self.readonly_coverage = next;
        accepted
    }

    /// Carry known readonly reports across a completely accounted source fragment.
    pub fn carry_readonly_fragment(
        &mut self,
        paired: &daw_plugin_host::parameter_events::Vst3PairedEvents,
        candidate_ordinals: &[usize],
    ) -> Option<Vst3ReadonlyProof> {
        let next = (|| {
            let coverage = self.readonly_coverage.as_ref()?;
            let baseline = self.baseline.as_ref()?;
            let ui = baseline.ui_registration.upgrade()?;
            if !Arc::ptr_eq(&coverage.baseline, baseline)
                || candidate_ordinals.is_empty()
                || paired.events.len() != candidate_ordinals.len()
                || paired.events.iter().any(|event| {
                    event.synthetic
                        || event.origin
                            != Some(daw_plugin_host::parameter_events::Vst3EventOrigin::Controller)
                })
                || is_registered_ui_thread(&ui) != Ok(true)
                || ui_registration_revision() != Some(baseline.ui_revision)
                || self.write_fence.quiescent_cut() != Some(baseline.write_cut)
                || self.write_fence.lifecycle.quiescent_cut() != Some(baseline.lifecycle_cut)
                || hosted_document_cut(&baseline.document_revision) != Some(baseline.document_cut)
                || self.write_fence.transfer.quiescent_cut() != Some(coverage.transfer_cut)
                || self.queue.vst3_roster_revision() != Some(baseline.roster_revision)
                || baseline.report_witness.cut() != Some(coverage.report_through)
            {
                return None;
            }
            let source_from = coverage.source_through;
            let mut source_through = source_from;
            for ordinal in candidate_ordinals {
                source_through = source_through.checked_add(1)?;
                if *ordinal != source_through {
                    return None;
                }
            }
            if self.queue.vst3_quiescent_cut() != Some(source_through) {
                return None;
            }
            Some(Vst3ReadonlyProof {
                source_from,
                source_through,
                report_through: coverage.report_through,
                roster_revision: baseline.roster_revision,
            })
        })();
        match next {
            Some(proof) => {
                if let Some(coverage) = &mut self.readonly_coverage {
                    coverage.source_through = proof.source_through;
                }
                Some(proof)
            }
            None => {
                self.readonly_coverage = None;
                None
            }
        }
    }

    pub fn successor(&self) -> Option<Self> {
        Some(Self {
            id: Uuid::new_v4().to_string(),
            floor: self.queue.vst3_owner_floor()?,
            queue: Arc::clone(&self.queue),
            write_fence: Arc::clone(&self.write_fence),
            baseline: None,
            readonly_coverage: None,
        })
    }
}

pub(crate) struct HostedReloadReceipt {
    pub owner: HostedPluginDocument,
    pub adoption: Option<HostedReloadIdentity>,
    pub is_vst3: bool,
    pub vst3_stream: Option<HostedVst3Stream>,
}

pub(crate) fn state_digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
