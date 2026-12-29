pub(in crate::commands::graph) use super::super::wire::GrinderModelReceipt;
use super::state::GraphRegistry;
use daw_dsp::grinder::nam::native_admission::NativeNamLease;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::sync::Weak;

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
