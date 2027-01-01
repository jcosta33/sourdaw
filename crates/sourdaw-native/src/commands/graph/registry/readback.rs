use super::super::ledger::{proven_popped, QueueBudgets};
use super::devices::DeviceEntry;
use super::state::GraphRegistry;
use super::strips::StripKind;
use crate::commands::hosted_parameter_touch::{self, HostedTouchReply, PendingHostedTouch};
use daw_engine::scheduler::{FermenterReading, GraphProgressSnapshot, ScoringReading};
use daw_engine::timeline::DeviceParamTarget;
use std::collections::{BTreeMap, HashMap, HashSet};

#[cfg(test)]
use super::super::ledger::{DeviceParamStamp, PendingStamp};
#[cfg(test)]
use daw_engine::timeline::AutomationTarget;

impl GraphRegistry {
    pub(crate) fn bus_native_id(&self, id: &str) -> Option<usize> {
        self.strips
            .get(id)
            .and_then(|strip| (strip.kind == StripKind::Bus).then_some(strip.native_id))
    }

    pub(crate) fn bus_id_for_native_id(&self, native_id: usize) -> Option<&str> {
        self.strips.iter().find_map(|(id, strip)| {
            (strip.kind == StripKind::Bus && strip.native_id == native_id).then_some(id.as_str())
        })
    }

    /// Control-side only. Clones and topology replacements keep this namespace;
    /// retirement advances the epoch, and a new NativeHost gets a new namespace.
    pub(crate) fn engine_incarnation(&self) -> Option<String> {
        if self.engine_epoch == u64::MAX {
            // The saturating retirement epoch can no longer witness uniqueness.
            return None;
        }
        Some(format!("{}:{}", self.engine_lifetime, self.engine_epoch))
    }

    /// Number a fence this process published outside [`map_batch`] — the
    /// transport maps install, which sends its own batch
    /// (`commands::engine_transport`).
    ///
    /// The engine numbers every fence it drains without caring which command
    /// sent it, so [`Self::batches_sent`] is only comparable to
    /// `batches_applied` while it counts them all. A fence left unnumbered
    /// here would leave every later batch's [`PendingStamp::admitted_batch`]
    /// below the count it is held against, and the ledger would release a
    /// stamp on a batch horizon it had not actually cleared.
    ///
    /// Called after the push succeeds, for the same reason `map_batch`'s own
    /// increment lives on a clone the caller only commits on success: a batch
    /// the ring refused is not a fence.
    pub(crate) fn record_fenced_batch(&mut self) -> u64 {
        self.batches_sent += 1;
        self.batches_sent
    }

    pub(in crate::commands::graph) fn batches_sent(&self) -> u64 {
        self.batches_sent
    }

    pub(in crate::commands::graph) fn seed_queue_budgets(&self) -> QueueBudgets {
        QueueBudgets::seeded_from_ledgers(
            &self.automation_pending,
            self.has_admitted_ramp,
            &self.device_param_pending,
            self.batches_sent,
        )
    }

    pub(in crate::commands::graph) fn commit_queue_budgets(&mut self, budgets: QueueBudgets) {
        self.automation_pending = budgets.automation;
        self.has_admitted_ramp = budgets.has_admitted_ramp;
        self.device_param_pending = budgets.device_params;
        self.batches_sent += 1;
    }

    pub(in crate::commands::graph) fn has_admitted_ramp(&self) -> bool {
        self.has_admitted_ramp
    }

    pub(in crate::commands::graph) fn has_note_sink(&self) -> bool {
        self.devices.values().any(DeviceEntry::note_sink)
    }

    pub(in crate::commands::graph) fn has_pending_automation(&self) -> bool {
        !self.automation_pending.is_empty()
    }

    pub(in crate::commands::graph) fn has_pending_device_params(&self) -> bool {
        !self.device_param_pending.is_empty()
    }

    pub(in crate::commands::graph) fn track_clip_coverage_matches(
        &self,
        strips: &HashSet<&str>,
    ) -> bool {
        self.strips.iter().all(|(id, strip)| {
            strip.kind != StripKind::Track
                || strip.clips.is_empty()
                || strip.contributes_audio == strips.contains(id.as_str())
        })
    }

    pub(in crate::commands::graph) fn populates_noncontributing_clip_strip(
        &self,
        strips: &HashSet<&str>,
    ) -> bool {
        self.strips.iter().any(|(id, strip)| {
            strips.contains(id.as_str()) && !strip.contributes_audio && !strip.clips.is_empty()
        })
    }

    /// How many fences this registry has committed onto the engine's ring.
    ///
    /// Only a send the ring took advances it, so it is what separates a batch
    /// the engine was handed from one it refused.
    #[cfg(test)]
    pub(crate) fn fenced_batches(&self) -> u64 {
        self.batches_sent
    }

    #[cfg(test)]
    pub(in crate::commands::graph) fn automation_pending(
        &self,
    ) -> &HashMap<AutomationTarget, Vec<PendingStamp>> {
        &self.automation_pending
    }

    #[cfg(test)]
    pub(in crate::commands::graph) fn device_param_pending(
        &self,
    ) -> &HashMap<usize, Vec<DeviceParamStamp>> {
        &self.device_param_pending
    }

    /// Every track strip this registry holds, keyed by the *native* track id
    /// the engine knows it by.
    ///
    /// Buses are not metered by this map: a bus strip has no engine-side
    /// meter to key, so naming one here would promise a reading nothing
    /// publishes.
    pub(crate) fn track_strip_ids(&self) -> HashMap<usize, &str> {
        self.strips
            .iter()
            .filter(|(_, entry)| entry.kind == StripKind::Track)
            .map(|(strip_id, entry)| (entry.native_id, strip_id.as_str()))
            .collect()
    }

    /// What every scoring body this registry holds last detected, keyed by the
    /// device id the app knows it by.
    ///
    /// Keyed for every such device the registry knows, on whatever strip and
    /// carried or not — the same law the meters take: the renderer decides
    /// which readings it may trust from its own carried set, and a map that
    /// dropped the uncarried ones would leave a missing entry meaning either
    /// "no such device" or "not yours to read".
    pub(crate) fn scoring_readings(&self) -> BTreeMap<String, ScoringReading> {
        self.devices
            .iter()
            .filter_map(|(device_id, entry)| {
                entry
                    .scoring_telemetry
                    .as_ref()
                    .map(|telemetry| (device_id.clone(), telemetry.snapshot()))
            })
            .collect()
    }

    /// What every Fermenter body this registry holds last rendered, keyed by
    /// the device id the app knows it by.
    ///
    /// Keyed for every such device the registry knows, on whatever strip and
    /// carried or not — the same law [`Self::scoring_readings`] states: the
    /// renderer decides which readings it may trust from its own carried set,
    /// and a map that dropped the uncarried ones would leave a missing entry
    /// meaning either "no such device" or "not yours to read".
    pub(crate) fn fermenter_readings(&self) -> BTreeMap<String, FermenterReading> {
        self.devices
            .iter()
            .filter_map(|(device_id, entry)| {
                entry
                    .fermenter_telemetry
                    .as_ref()
                    .map(|telemetry| (device_id.clone(), telemetry.snapshot()))
            })
            .collect()
    }

    /// The engine-native track id for a project strip, when that strip is a track.
    ///
    /// Buses and unknown ids return `None`. This is the one mapping from the
    /// project's strip identity onto the `usize` [`daw_engine::EngineHandle`]
    /// already uses — callers must not invent a parallel space.
    pub(crate) fn track_native_id(&self, strip_id: &str) -> Option<usize> {
        self.strips
            .get(strip_id)
            .and_then(|entry| (entry.kind == StripKind::Track).then_some(entry.native_id))
    }

    /// A strip's realized insert chain, in chain order. Empty for a strip this
    /// registry does not hold.
    #[cfg(test)]
    pub(crate) fn strip_chain(&self, strip_id: &str) -> &[String] {
        self.strips
            .get(strip_id)
            .map(|strip| strip.device_ids.as_slice())
            .unwrap_or_default()
    }

    pub(in crate::commands::graph) fn pending_hosted_touch_count(&self) -> usize {
        self.hosted_touch_pending.len()
    }

    pub(in crate::commands::graph) fn record_hosted_touch_receipts(
        &mut self,
        receipts: &[PendingHostedTouch],
    ) {
        self.hosted_touch_pending.extend_from_slice(receipts);
    }

    #[cfg(test)]
    pub(in crate::commands::graph) fn pending_hosted_touch_receipts(
        &self,
    ) -> &[PendingHostedTouch] {
        &self.hosted_touch_pending
    }

    pub(in crate::commands::graph) fn finish_hosted_touch_receipts(
        &mut self,
        expected: Option<&str>,
        replies: &mut [HostedTouchReply],
    ) {
        let current = self.engine_incarnation();
        if hosted_parameter_touch::fence_incarnation(replies, expected, current.as_deref()) {
            self.reconcile_hosted_touch_receipts();
        }
    }

    pub(in crate::commands::graph) fn reconcile_hosted_touch_receipts(&mut self) {
        let incarnation = self.engine_incarnation();
        let queued = &mut self.device_param_pending;
        let mut awaiting_earlier = false;
        self.hosted_touch_pending.retain(|pending| {
            if incarnation.as_deref() != Some(pending.engine_incarnation.as_str()) {
                return false;
            }
            if awaiting_earlier {
                return true;
            }
            let Some(result) = pending.receipt.read() else {
                awaiting_earlier = true;
                return true;
            };
            if result.refusal.is_none() && pending.clears_queue() {
                if let Some(stamps) = queued.get_mut(&pending.effect_id) {
                    let param = DeviceParamTarget::Hosted {
                        id: pending.parameter_id,
                    };
                    stamps.retain(|stamp| {
                        stamp.param != param || stamp.admitted_batch > pending.admitted_batch
                    });
                }
            }
            false
        });
    }

    /// Subtract from the ledger exactly what the engine's progress echo
    /// proves has left its fixed queue — never a count, always a per-stamp
    /// proof, because a stamp the ledger's own mirrored cancellations already
    /// removed must not release a second slot.
    ///
    /// The proof is [`proven_popped`], and a stamp it does not prove stays
    /// charged: a stale echo, an engine restart, or a stamp the engine dropped
    /// by a law with no mirror here (a foreign seek, a stop-edge hold) all
    /// degrade the same direction — the ledger over-refuses until a later echo,
    /// never under-refuses.
    pub(in crate::commands::graph) fn release_landed(&mut self, progress: GraphProgressSnapshot) {
        self.reconcile_hosted_touch_receipts();
        self.automation_pending.retain(|_, queued| {
            queued.retain_mut(|stamp| {
                !proven_popped(
                    progress,
                    stamp.admitted_batch,
                    stamp.at_frame,
                    &mut stamp.landed_wraps,
                )
            });
            !queued.is_empty()
        });
        self.device_param_pending.retain(|_, queued| {
            queued.retain_mut(|stamp| {
                !proven_popped(
                    progress,
                    stamp.admitted_batch,
                    stamp.at_frame,
                    &mut stamp.landed_wraps,
                )
            });
            !queued.is_empty()
        });
    }
}
