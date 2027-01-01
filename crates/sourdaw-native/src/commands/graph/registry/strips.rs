use super::state::GraphRegistry;
use daw_engine::timeline::{
    ClipFade, ClipFadeInterval, ClipPassScope, ClipPlacement, ClipPlayback, ClipWindow,
    MAX_TIMELINE_BUSES, MAX_TIMELINE_TRACKS,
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
    pub(in crate::commands::graph::registry) id: usize,
    pub(in crate::commands::graph::registry) material: Option<Arc<()>>,
    pub(in crate::commands::graph::registry) placement: ClipPlacement,
    pub(in crate::commands::graph::registry) window: ClipWindow,
    pub(in crate::commands::graph::registry) fade: ClipFade,
    pub(in crate::commands::graph::registry) fade_in_interval: Option<ClipFadeInterval>,
    pub(in crate::commands::graph::registry) fade_out_interval: Option<ClipFadeInterval>,
    pub(in crate::commands::graph::registry) scope: ClipPassScope,
    pub(in crate::commands::graph::registry) rate: u32,
    pub(in crate::commands::graph::registry) gain: u32,
}

pub(in crate::commands::graph) struct RealizedClipSpec {
    pub(in crate::commands::graph) id: usize,
    pub(in crate::commands::graph) material: Option<Arc<()>>,
    pub(in crate::commands::graph) placement: ClipPlacement,
    pub(in crate::commands::graph) window: ClipWindow,
    pub(in crate::commands::graph) playback: ClipPlayback,
    pub(in crate::commands::graph) fade_in_interval: Option<ClipFadeInterval>,
    pub(in crate::commands::graph) fade_out_interval: Option<ClipFadeInterval>,
    pub(in crate::commands::graph) scope: ClipPassScope,
}

impl RealizedClip {
    pub(in crate::commands::graph) fn new(spec: RealizedClipSpec) -> Self {
        Self {
            id: spec.id,
            material: spec.material,
            placement: spec.placement,
            window: spec.window,
            fade: spec.playback.fade,
            fade_in_interval: spec.fade_in_interval,
            fade_out_interval: spec.fade_out_interval,
            scope: spec.scope,
            rate: spec.playback.playback_rate.to_bits(),
            gain: spec.playback.gain.to_bits(),
        }
    }

    pub(in crate::commands::graph) const fn id(&self) -> usize {
        self.id
    }

    #[cfg(test)]
    pub(in crate::commands::graph) const fn placement(&self) -> ClipPlacement {
        self.placement
    }

    #[cfg(test)]
    pub(in crate::commands::graph) const fn fade(&self) -> ClipFade {
        self.fade
    }

    #[cfg(test)]
    pub(in crate::commands::graph) const fn fade_in_interval(&self) -> Option<ClipFadeInterval> {
        self.fade_in_interval
    }

    #[cfg(test)]
    pub(in crate::commands::graph) fn material(&self) -> Option<&Arc<()>> {
        self.material.as_ref()
    }

    #[cfg(test)]
    pub(in crate::commands::graph) fn set_material(&mut self, material: Option<Arc<()>>) {
        self.material = material;
    }

    pub(in crate::commands::graph) fn identical(&self, other: &Self) -> bool {
        self.material
            .as_ref()
            .zip(other.material.as_ref())
            .is_some_and(|(a, b)| Arc::ptr_eq(a, b))
            && self.placement == other.placement
            && self.window == other.window
            && self.fade == other.fade
            && self.fade_in_interval == other.fade_in_interval
            && self.fade_out_interval == other.fade_out_interval
            && self.scope == other.scope
            && self.rate == other.rate
            && self.gain == other.gain
    }
}

#[derive(Clone, Debug)]
pub(in crate::commands::graph) struct VcaEntry {
    pub(in crate::commands::graph::registry) native_id: usize,
    pub(in crate::commands::graph::registry) muted: bool,
    pub(in crate::commands::graph::registry) soloed: bool,
}

impl VcaEntry {
    pub(in crate::commands::graph) fn new(native_id: usize, muted: bool, soloed: bool) -> Self {
        Self {
            native_id,
            muted,
            soloed,
        }
    }

    pub(in crate::commands::graph) const fn native_id(&self) -> usize {
        self.native_id
    }

    pub(in crate::commands::graph) const fn muted(&self) -> bool {
        self.muted
    }

    pub(in crate::commands::graph) const fn soloed(&self) -> bool {
        self.soloed
    }
}

#[derive(Clone, Debug)]
pub(in crate::commands::graph) struct StripEntry {
    pub(in crate::commands::graph::registry) native_id: usize,
    pub(in crate::commands::graph::registry) kind: StripKind,
    pub(in crate::commands::graph::registry) vca_multiplier: f32,
    pub(in crate::commands::graph::registry) soloed: bool,
    pub(in crate::commands::graph::registry) solo_safe: bool,
    pub(in crate::commands::graph::registry) vca_id: Option<String>,
    pub(in crate::commands::graph::registry) contributes_audio: bool,
    /// The realized insert chain, in chain order — what the strip report
    /// observes. A degraded device never enters it.
    pub(in crate::commands::graph::registry) device_ids: Vec<String>,
    /// The engine clip ids scheduled on this strip, so a later batch can take
    /// them off again; the strip's clip capacity is counted against them.
    pub(in crate::commands::graph::registry) clips: Arc<Vec<RealizedClip>>,
    pub(in crate::commands::graph::registry) send_bus_ids: Vec<String>,
    pub(in crate::commands::graph::registry) output: StripOutput,
}

impl StripEntry {
    pub(in crate::commands::graph) fn new(
        native_id: usize,
        kind: StripKind,
        vca_multiplier: f32,
        soloed: bool,
        solo_safe: bool,
        vca_id: Option<String>,
        contributes_audio: bool,
    ) -> Self {
        Self {
            native_id,
            kind,
            vca_multiplier,
            soloed,
            solo_safe,
            vca_id,
            contributes_audio,
            device_ids: Vec::new(),
            clips: Arc::new(Vec::new()),
            send_bus_ids: Vec::new(),
            output: StripOutput::Master,
        }
    }

    pub(in crate::commands::graph) fn with_device_ids(mut self, device_ids: Vec<String>) -> Self {
        self.device_ids = device_ids;
        self
    }

    pub(in crate::commands::graph) const fn native_id(&self) -> usize {
        self.native_id
    }

    pub(in crate::commands::graph) const fn kind(&self) -> StripKind {
        self.kind
    }

    pub(in crate::commands::graph) const fn vca_multiplier(&self) -> f32 {
        self.vca_multiplier
    }

    pub(in crate::commands::graph) const fn soloed(&self) -> bool {
        self.soloed
    }

    pub(in crate::commands::graph) const fn solo_safe(&self) -> bool {
        self.solo_safe
    }

    pub(in crate::commands::graph) fn vca_id(&self) -> Option<&str> {
        self.vca_id.as_deref()
    }

    pub(in crate::commands::graph) const fn contributes_audio(&self) -> bool {
        self.contributes_audio
    }

    pub(in crate::commands::graph) fn device_ids(&self) -> &[String] {
        &self.device_ids
    }

    pub(in crate::commands::graph) fn clips(&self) -> &Arc<Vec<RealizedClip>> {
        &self.clips
    }

    pub(in crate::commands::graph) fn send_bus_ids(&self) -> &[String] {
        &self.send_bus_ids
    }

    pub(in crate::commands::graph) const fn output(&self) -> StripOutput {
        self.output
    }

    pub(in crate::commands::graph) const fn route_target(&self) -> StripOutput {
        match self.kind {
            StripKind::Track => StripOutput::Track(self.native_id),
            StripKind::Bus => StripOutput::Bus(self.native_id),
        }
    }
}

impl GraphRegistry {
    pub(in crate::commands::graph) fn has_strip(&self, strip_id: &str) -> bool {
        self.strips.contains_key(strip_id)
    }

    pub(in crate::commands::graph) fn strip(&self, strip_id: &str) -> Option<&StripEntry> {
        self.strips.get(strip_id)
    }

    pub(in crate::commands::graph) fn strip_ids(&self) -> impl Iterator<Item = &str> {
        self.strips.keys().map(String::as_str)
    }

    #[cfg(test)]
    pub(in crate::commands::graph) fn strip_count(&self) -> usize {
        self.strips.len()
    }

    pub(in crate::commands::graph) fn track_count(&self) -> usize {
        self.track_count
    }

    pub(in crate::commands::graph) fn bus_count(&self) -> usize {
        self.bus_count
    }

    pub(in crate::commands::graph) fn insert_strip(&mut self, strip_id: String, entry: StripEntry) {
        let kind = entry.kind();
        if self.strips.insert(strip_id, entry).is_none() {
            match kind {
                StripKind::Track => self.track_count += 1,
                StripKind::Bus => self.bus_count += 1,
            }
        }
    }

    pub(in crate::commands::graph) fn set_input_monitor(
        &mut self,
        native_track_id: usize,
        enabled: bool,
    ) {
        if enabled {
            self.input_monitor_tracks.insert(native_track_id);
        } else {
            self.input_monitor_tracks.remove(&native_track_id);
        }
    }

    pub(in crate::commands::graph) fn has_input_monitoring(&self) -> bool {
        !self.input_monitor_tracks.is_empty()
    }

    pub(in crate::commands::graph) fn set_track_contributes_audio(
        &mut self,
        strip_id: &str,
        contributes_audio: bool,
    ) {
        if let Some(strip) = self.strips.get_mut(strip_id) {
            strip.contributes_audio = contributes_audio;
        }
    }

    pub(in crate::commands::graph) fn rewind_node_allocator_to(
        &mut self,
        installed: &GraphRegistry,
    ) {
        self.next_node_id = installed.next_node_id;
    }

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
