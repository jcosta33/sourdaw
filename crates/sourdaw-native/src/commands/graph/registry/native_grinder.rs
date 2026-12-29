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
    pub(in crate::commands::graph) effect: usize,
    pub(in crate::commands::graph) authority: Arc<AtomicU64>,
    pub(in crate::commands::graph) request: u64,
    pub(in crate::commands::graph) lease: Option<Weak<NativeNamLease>>,
    pub(in crate::commands::graph) applied: Option<Arc<AtomicBool>>,
    pub(in crate::commands::graph) receipt: GrinderModelReceipt,
}

impl GraphRegistry {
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
