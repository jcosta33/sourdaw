use super::super::automation::RampedParam;
use super::super::strips::TimelineVca;
use super::model::TimelineGraph;

impl TimelineGraph {
    pub(crate) fn add_vca(&mut self, vca: TimelineVca) {
        if !vca.gain.value().is_finite() || vca.gain.value() < 0.0 {
            return;
        }
        if self.vcas.iter().any(|existing| existing.id == vca.id) {
            self.diagnostics.record_id_collision();
            return;
        }
        if self.vcas.len() == self.vcas.capacity() {
            self.diagnostics.record_capacity_refusal();
            return;
        }
        self.vcas.push(vca);
    }

    pub(crate) fn remove_vca(&mut self, id: usize) {
        let Some(index) = self.vcas.iter().position(|vca| vca.id == id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        self.vcas.remove(index);
        for track in self.tracks.iter_mut() {
            if track.vca_id == Some(id) {
                track.vca_id = None;
            }
        }
        for bus in self.buses.iter_mut() {
            if bus.vca_id == Some(id) {
                bus.vca_id = None;
            }
        }
    }

    /// Set immediate VCA gain and clear any active or pending `VcaGain` automation.
    pub(crate) fn set_vca_gain(&mut self, id: usize, gain: f32) {
        if !gain.is_finite() || gain < 0.0 {
            return;
        }
        let Some(vca) = self.vca_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        vca.gain = RampedParam::new(gain);
    }

    pub(crate) fn set_vca_mute(&mut self, id: usize, muted: bool) {
        let Some(vca) = self.vca_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        vca.muted = muted;
    }

    pub(crate) fn set_vca_solo(&mut self, id: usize, soloed: bool) {
        let Some(vca) = self.vca_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        vca.soloed = soloed;
    }

    pub(crate) fn set_track_vca(&mut self, track_id: usize, vca_id: Option<usize>) {
        if let Some(id) = vca_id {
            if !self.vcas.iter().any(|vca| vca.id == id) {
                self.diagnostics.record_unknown_target();
                return;
            }
        }
        let Some(track) = self.track_mut(track_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.vca_id = vca_id;
    }

    pub(crate) fn set_bus_vca(&mut self, bus_id: usize, vca_id: Option<usize>) {
        if let Some(id) = vca_id {
            if !self.vcas.iter().any(|vca| vca.id == id) {
                self.diagnostics.record_unknown_target();
                return;
            }
        }
        let Some(bus) = self.bus_mut(bus_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        bus.vca_id = vca_id;
    }

    pub(crate) fn set_track_solo(&mut self, id: usize, soloed: bool) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.soloed = soloed;
    }

    pub(crate) fn set_track_solo_safe(&mut self, id: usize, solo_safe: bool) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.solo_safe = solo_safe;
    }

    pub(crate) fn set_bus_solo(&mut self, id: usize, soloed: bool) {
        let Some(bus) = self.bus_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        bus.soloed = soloed;
    }

    pub(crate) fn set_bus_solo_safe(&mut self, id: usize, solo_safe: bool) {
        let Some(bus) = self.bus_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        bus.solo_safe = solo_safe;
    }

    pub(in crate::timeline) fn vca_mut(&mut self, id: usize) -> Option<&mut TimelineVca> {
        self.vcas.iter_mut().find(|vca| vca.id == id)
    }
}
