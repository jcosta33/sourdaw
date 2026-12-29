use super::state::GraphRegistry;
use daw_engine::timeline::{
    ClipFade, ClipPassScope, ClipPlacement, ClipWindow, MAX_TIMELINE_BUSES, MAX_TIMELINE_TRACKS,
};
use std::sync::Arc;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(in crate::commands::graph) enum StripKind {
    Track,
    Bus,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(in crate::commands::graph) enum StripOutput {
    Master,
    /// The *native* id of the destination, with the kind it had when routed.
    Track(usize),
    Bus(usize),
}

#[derive(Clone, Debug)]
pub(in crate::commands::graph) struct RealizedClip {
    pub(in crate::commands::graph) id: usize,
    pub(in crate::commands::graph) material: Option<Arc<()>>,
    pub(in crate::commands::graph) placement: ClipPlacement,
    pub(in crate::commands::graph) window: ClipWindow,
    pub(in crate::commands::graph) fade: ClipFade,
    pub(in crate::commands::graph) scope: ClipPassScope,
    pub(in crate::commands::graph) rate: u32,
    pub(in crate::commands::graph) gain: u32,
}

impl RealizedClip {
    pub(in crate::commands::graph) fn identical(&self, other: &Self) -> bool {
        self.material
            .as_ref()
            .zip(other.material.as_ref())
            .is_some_and(|(a, b)| Arc::ptr_eq(a, b))
            && self.placement == other.placement
            && self.window == other.window
            && self.fade == other.fade
            && self.scope == other.scope
            && self.rate == other.rate
            && self.gain == other.gain
    }
}

#[derive(Clone, Debug)]
pub(in crate::commands::graph) struct VcaEntry {
    pub(in crate::commands::graph) native_id: usize,
    pub(in crate::commands::graph) muted: bool,
    pub(in crate::commands::graph) soloed: bool,
}

#[derive(Clone, Debug)]
pub(in crate::commands::graph) struct StripEntry {
    pub(in crate::commands::graph) native_id: usize,
    pub(in crate::commands::graph) kind: StripKind,
    pub(in crate::commands::graph) vca_multiplier: f32,
    pub(in crate::commands::graph) soloed: bool,
    pub(in crate::commands::graph) solo_safe: bool,
    pub(in crate::commands::graph) vca_id: Option<String>,
    pub(in crate::commands::graph) contributes_audio: bool,
    /// The realized insert chain, in chain order — what the strip report
    /// observes. A degraded device never enters it.
    pub(in crate::commands::graph) device_ids: Vec<String>,
    /// The engine clip ids scheduled on this strip, so a later batch can take
    /// them off again; the strip's clip capacity is counted against them.
    pub(in crate::commands::graph) clips: Arc<Vec<RealizedClip>>,
    pub(in crate::commands::graph) send_bus_ids: Vec<String>,
    pub(in crate::commands::graph) output: StripOutput,
}

impl StripEntry {
    pub(in crate::commands::graph) const fn route_target(&self) -> StripOutput {
        match self.kind {
            StripKind::Track => StripOutput::Track(self.native_id),
            StripKind::Bus => StripOutput::Bus(self.native_id),
        }
    }
}

impl GraphRegistry {
    pub(in crate::commands::graph) fn allocate_node_id(&mut self) -> usize {
        let id = self.next_node_id;
        self.next_node_id += 1;
        id
    }

    pub(in crate::commands::graph) fn allocate_effect_id(&mut self) -> usize {
        let id = self.next_effect_id;
        self.next_effect_id += 1;
        id
    }

    pub(in crate::commands::graph) fn strip_routed_to_effectively_soloed(
        &self,
        mut target: StripOutput,
    ) -> bool {
        for _ in 0..(MAX_TIMELINE_TRACKS + MAX_TIMELINE_BUSES) {
            let next_native = match target {
                StripOutput::Master => return false,
                StripOutput::Track(native_id) | StripOutput::Bus(native_id) => native_id,
            };
            let Some(next) = self
                .strips
                .values()
                .find(|entry| entry.native_id == next_native)
            else {
                return false;
            };
            let next_soloed = next.soloed
                || next
                    .vca_id
                    .as_ref()
                    .and_then(|id| self.vcas.get(id))
                    .is_some_and(|vca| vca.soloed);
            if next_soloed {
                return true;
            }
            target = next.output;
        }
        false
    }
}
