use super::state::GraphRegistry;
use daw_dsp::grinder::nam::native_admission::NativeNamLease;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::sync::Weak;

/// Resolves the app's string ids onto engine node ids and holds the strip
/// facts batch validation reads. One registry per live engine (on
/// [`AppState`]); an offline render builds a fresh one per call, because its
/// batch must be self-contained.
///
/// The registry also carries the cross-batch queue ledger (see
/// [`QueueBudgets`]): what earlier accepted batches left queued on the
/// engine's fixed per-parameter queues, so a later batch cannot overflow a
/// queue an earlier one filled. Stamps leave the ledger by exactly three
/// laws, each a mirror of an engine law, never a guess: a replace/hold's
/// stale-cancellation and a backward locate mirror the queues' own
/// cancellation ([`QueueBudgets`]); and [`Self::release_landed`] subtracts
/// what the engine's progress echo **proves** has left its queue
/// ([`proven_popped`]). The echo lags
/// the engine, so the ledger may over-refuse for a batch or two; it never
/// under-refuses, because nothing is released ahead of proof. An offline
/// render's fresh registry keeps the ledger exact for its one
/// self-contained batch.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrinderModelReceipt {
    pub track_id: String,
    pub device_id: String,
    pub engine_id: String,
    pub target_generation: String,
    pub request_id: String,
    pub content_hash: String,
}

#[derive(Clone, Debug)]
pub(in crate::commands::graph) struct NativeGrinderEntry {
    pub(in crate::commands::graph::registry) effect: usize,
    pub(in crate::commands::graph::registry) authority: Arc<AtomicU64>,
    pub(in crate::commands::graph::registry) request: u64,
    pub(in crate::commands::graph::registry) lease: Option<Weak<NativeNamLease>>,
    pub(in crate::commands::graph::registry) applied: Option<Arc<AtomicBool>>,
    pub(in crate::commands::graph::registry) receipt: GrinderModelReceipt,
}

impl NativeGrinderEntry {
    pub(in crate::commands::graph) fn new(
        effect: usize,
        authority: Arc<AtomicU64>,
        request: u64,
        lease: Option<Weak<NativeNamLease>>,
        applied: Option<Arc<AtomicBool>>,
        receipt: GrinderModelReceipt,
    ) -> Self {
        Self {
            effect,
            authority,
            request,
            lease,
            applied,
            receipt,
        }
    }
}

impl GraphRegistry {
    pub(in crate::commands::graph) fn insert_grinder_model(
        &mut self,
        device_id: String,
        entry: NativeGrinderEntry,
    ) {
        self.grinder_models.insert(device_id, entry);
    }

    pub(in crate::commands::graph) fn grinder_model_count(&self) -> usize {
        self.grinder_models.len()
    }

    pub(in crate::commands::graph) fn prune_grinder_models(&mut self) {
        self.grinder_models.retain(|id, entry| {
            self.devices
                .get(id)
                .is_some_and(|device| device.native_effect_id == entry.effect)
        });
    }

    pub(in crate::commands::graph) fn retire_replaced_grinder_models(
        &self,
        replacement: &GraphRegistry,
    ) {
        for (id, old) in &self.grinder_models {
            if !replacement
                .grinder_models
                .get(id)
                .is_some_and(|new| Arc::ptr_eq(&new.authority, &old.authority))
            {
                old.authority.store(0, Ordering::Release);
            }
        }
    }

    pub(crate) fn native_grinder_readback(&self, engine_id: u64) -> Vec<GrinderModelReceipt> {
        self.grinder_models
            .iter()
            .filter_map(|(id, entry)| {
                let device = self.devices.get(id)?;
                if device.native_effect_id != entry.effect
                    || entry.receipt.engine_id != engine_id.to_string()
                    || entry.authority.load(Ordering::Acquire) != entry.request
                {
                    return None;
                }
                let applied = match &entry.lease {
                    Some(lease) => lease.upgrade().is_some_and(|lease| lease.is_live()),
                    None => entry
                        .applied
                        .as_ref()
                        .is_some_and(|applied| applied.load(Ordering::Acquire)),
                };
                if applied {
                    Some(entry.receipt.clone())
                } else {
                    None
                }
            })
            .collect()
    }
}
