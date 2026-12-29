use super::super::ledger::{DeviceParamStamp, PendingStamp};
use super::devices::DeviceEntry;
use super::native_grinder::NativeGrinderEntry;
use super::routes::{AdmittedClapAuxReturns, AdmittedDetectorRoute};
use super::strips::{StripEntry, VcaEntry};
use daw_engine::timeline::AutomationTarget;
use std::collections::{HashMap, HashSet};

/// Graph-owned effect ids start far above the plugin range (`EngineHandle`
/// reserves plugin ids from 1000 upward) so the two allocators can never
/// collide in the scheduler's shared effect table.
pub(in crate::commands::graph) const FIRST_GRAPH_EFFECT_ID: usize = 2_000_000;

#[derive(Clone, Debug)]
pub struct GraphRegistry {
    pub(crate) timeline_owner: Option<String>,
    pub(in crate::commands::graph) strips: HashMap<String, StripEntry>,
    pub(in crate::commands::graph) vcas: HashMap<String, VcaEntry>,
    pub(in crate::commands::graph) input_monitor_tracks: HashSet<usize>,
    pub(in crate::commands::graph) devices: HashMap<String, DeviceEntry>,
    pub(in crate::commands::graph) detector_route: Option<AdmittedDetectorRoute>,
    pub(in crate::commands::graph) clap_aux_returns: AdmittedClapAuxReturns,
    pub(in crate::commands::graph) track_count: usize,
    pub(in crate::commands::graph) bus_count: usize,
    pub(in crate::commands::graph) next_node_id: usize,
    pub(in crate::commands::graph) next_effect_id: usize,
    pub(crate) runtime_revision: u64,
    pub(crate) engine_epoch: u64,
    pub(in crate::commands::graph) engine_lifetime: uuid::Uuid,
    /// Fenced batches this registry has committed onto the live engine's
    /// ring — the control-side twin of the drain's `batches_applied` count.
    /// Every send is one fence ([`daw_engine::EngineHandle::send_graph_batch`])
    /// and this module is that fence's only producer, so batch `n` here is
    /// batch `n` in the engine's echo. That identity is an assumption, not a
    /// guarantee: this counter and the ledger stamps numbered from it are only
    /// comparable to `batches_applied` while both count the same stream, so an
    /// engine-restart path must reset the registry's ledger and this counter
    /// together with the engine's — a counter left ahead of a restarted echo
    /// only over-refuses, but the invariant belongs where the counter lives.
    /// [`GraphRegistry::reset_for_engine_restart`] is where a restart
    /// discharges it.
    pub(in crate::commands::graph) batches_sent: u64,
    pub(in crate::commands::graph) automation_pending: HashMap<AutomationTarget, Vec<PendingStamp>>,
    pub(in crate::commands::graph) device_param_pending: HashMap<usize, Vec<DeviceParamStamp>>,
    pub(in crate::commands::graph) grinder_models: HashMap<String, NativeGrinderEntry>,
}

impl Default for GraphRegistry {
    fn default() -> Self {
        Self {
            timeline_owner: None,
            strips: HashMap::new(),
            vcas: HashMap::new(),
            input_monitor_tracks: HashSet::new(),
            devices: HashMap::new(),
            detector_route: None,
            clap_aux_returns: [None; 2],
            track_count: 0,
            bus_count: 0,
            next_node_id: 1,
            next_effect_id: FIRST_GRAPH_EFFECT_ID,
            runtime_revision: 0,
            engine_epoch: 0,
            engine_lifetime: uuid::Uuid::new_v4(),
            batches_sent: 0,
            automation_pending: HashMap::new(),
            device_param_pending: HashMap::new(),
            grinder_models: HashMap::new(),
        }
    }
}
