use super::devices::remove_device_op;
use super::reports::touch;
use super::state::GraphRegistry;
use super::strips::{StripEntry, StripKind, VcaEntry};
use daw_engine::scheduler::GraphCommand;
use std::sync::atomic::Ordering;

/// [`GraphRegistry::release_engine_plugin`]'s answer: the ops the release
/// produced, and which strips they touched.
pub(crate) struct EngineReleaseResult {
    pub(crate) ops: Vec<GraphCommand>,
    pub(crate) touched_strip_ids: Vec<String>,
}

impl GraphRegistry {
    /// Retire everything this registry built, returning the engine ops that do
    /// it and leaving the registry holding no strip and no device.
    ///
    /// A strip's chain devices are retired before the strip itself:
    /// [`GraphCommand::RemoveTrack`] leaves a track's effects registered but
    /// detached, so a topology replaced without this would strand one entry of
    /// the scheduler's shared effect table per device per play until the table
    /// is full.
    ///
    /// Three things deliberately survive the teardown. The node and effect id
    /// allocators keep counting, so a rebuilt strip never reuses an id the
    /// engine has not finished with — `AddTrack` answers a colliding id by
    /// silently retiring the track it was handed, which would lose a strip with
    /// no refusal anywhere. `runtime_revision` keeps counting because the
    /// correlation law is about this registry's history, not its contents. And
    /// `batches_sent` keeps counting because it numbers fences against the
    /// engine's own applied count: that stream is not restarting here, only the
    /// graph it carries. The restart that *does* replace the engine goes
    /// through [`Self::reset_for_engine_restart`], which zeroes the counter
    /// alongside this teardown.
    ///
    /// The queue ledgers do go, with the strips they describe: every stamp
    /// addresses a node or an effect this teardown removes, and a removed
    /// node's queue is removed with it.
    pub(crate) fn take_topology_down(&mut self) -> Vec<GraphCommand> {
        let mut strips: Vec<&StripEntry> = self.strips.values().collect();
        // Registry order is a `HashMap`'s, which is not an order at all. Native
        // id is creation order, so the teardown reads the way the build did.
        strips.sort_by_key(|entry| entry.native_id);

        let mut ops = Vec::new();
        for strip in strips {
            for device_id in &strip.device_ids {
                let Some(device) = self.devices.get(device_id) else {
                    continue;
                };
                ops.push(remove_device_op(strip.kind, strip.native_id, device));
            }
            ops.push(match strip.kind {
                StripKind::Track => GraphCommand::RemoveTrack(strip.native_id),
                StripKind::Bus => GraphCommand::RemoveBus(strip.native_id),
            });
        }

        let mut vcas: Vec<&VcaEntry> = self.vcas.values().collect();
        vcas.sort_by_key(|entry| entry.native_id);
        for vca in vcas {
            ops.push(GraphCommand::RemoveVca(vca.native_id));
        }

        self.timeline_owner = None;
        self.strips.clear();
        self.vcas.clear();
        self.input_monitor_tracks.clear();
        self.devices.clear();
        self.detector_route = None;
        self.clap_aux_returns = [None; 2];
        self.track_count = 0;
        self.bus_count = 0;
        self.automation_pending.clear();
        self.has_admitted_ramp = false;
        self.device_param_pending.clear();
        self.hosted_touch_pending.clear();
        ops
    }

    /// Drop everything this registry holds against one engine's ring, for a
    /// restart that replaces the engine itself.
    ///
    /// [`Self::take_topology_down`] is exactly the contents half — it clears
    /// the strips, the devices, their counts and both queue ledgers — and its
    /// three deliberate survivors are still right here: the node and effect
    /// allocators keep counting so no id is reused, and `runtime_revision`
    /// keeps counting because the correlation law is about this registry's
    /// history. Its ops are dropped rather than sent, because the nodes they
    /// address belong to an engine that no longer exists.
    ///
    /// `batches_sent` is the one field a restart treats differently, and it is
    /// why this is not just a teardown: the counter numbers fences against the
    /// engine's own `batches_applied`, and the replacing engine starts that
    /// count at zero. A counter left ahead of it holds every later batch's
    /// stamps against a horizon the new echo never reaches, so the ledger
    /// would over-refuse for the rest of the session.
    pub(crate) fn reset_for_engine_restart(&mut self) {
        for entry in self.grinder_models.values() {
            entry.authority.store(0, Ordering::Release);
        }
        self.grinder_models.clear();
        let _ops_for_an_engine_that_is_gone = self.take_topology_down();
        self.batches_sent = 0;
        self.engine_epoch = self.engine_epoch.saturating_add(1);
    }

    /// Take every chain entry naming `engine_plugin_id` out of the graph,
    /// returning the engine ops that do it.
    ///
    /// The step an unload owes before it retires an instance. A chain entry
    /// left naming a retired effect is not counted anywhere — the scheduler's
    /// `run_device` returns on a failed effect-table lookup — so it is a
    /// silent passthrough for as long as the entry stands, and only a topology
    /// replacement would clear it. A rolling engine gets no topology
    /// replacement, so the release has to be its own batch.
    ///
    /// Released, never retired, exactly as [`remove_device_op`] decides for any
    /// engine-owned device: the instance's lifetime belongs to the load that
    /// registered it, and the retirement this release precedes is
    /// `RemovePlugin`'s.
    ///
    /// The mutation is unconditional and knows nothing about whether the ops
    /// it returns ever reach the ring, so a caller whose send may be refused
    /// runs this on a working clone and commits the clone only once the engine
    /// has taken the batch — the law `map_batch` already follows.
    ///
    /// Usually one entry, possibly none when no strip holds the instance. The
    /// loop over several is defensive — `map_device` refuses a device id that
    /// is already in a chain, so one instance cannot be bound twice — and the
    /// ids are ordered so the ops a `HashMap` produced do not depend on its
    /// iteration order.
    ///
    /// `touched_strip_ids` names every strip a released device left, in
    /// first-touch order, for a caller building the strip reports an unload
    /// owes the same way `map_batch` builds its own — from the registry as it
    /// stands once the release actually commits.
    pub(crate) fn release_engine_plugin(&mut self, engine_plugin_id: usize) -> EngineReleaseResult {
        self.clear_detector_for_effect(engine_plugin_id);
        self.clear_clap_aux_return_for_effect(engine_plugin_id);
        let mut released: Vec<String> = self
            .devices
            .iter()
            .filter(|(_, device)| {
                device.engine_owned() && device.native_effect_id == engine_plugin_id
            })
            .map(|(device_id, _)| device_id.clone())
            .collect();
        released.sort();

        let mut ops = Vec::new();
        let mut touched_strip_ids: Vec<String> = Vec::new();
        for device_id in released {
            let Some(device) = self.devices.remove(&device_id) else {
                continue;
            };
            let Some(strip) = self.strips.get_mut(&device.strip_id) else {
                continue;
            };
            ops.push(remove_device_op(strip.kind, strip.native_id, &device));
            strip.device_ids.retain(|id| id != &device_id);
            touch(&mut touched_strip_ids, &device.strip_id);
        }
        EngineReleaseResult {
            ops,
            touched_strip_ids,
        }
    }

    /// Whether this registry still maps `device_id` onto an engine effect.
    #[cfg(test)]
    pub(crate) fn holds_device(&self, device_id: &str) -> bool {
        self.devices.contains_key(device_id)
    }

    /// Whether this registry still holds `strip_id`.
    #[cfg(test)]
    pub(crate) fn holds_strip(&self, strip_id: &str) -> bool {
        self.strips.contains_key(strip_id)
    }

    /// The allocators and the revision, for a test pinning what an engine
    /// restart deliberately leaves alone.
    #[cfg(test)]
    pub(crate) fn allocator_state(&self) -> (usize, usize, u64) {
        (
            self.next_node_id,
            self.next_effect_id,
            self.runtime_revision,
        )
    }

    #[cfg(test)]
    pub(crate) fn set_allocator_state(&mut self, next_node_id: usize, next_effect_id: usize) {
        self.next_node_id = next_node_id;
        self.next_effect_id = next_effect_id;
    }
}
