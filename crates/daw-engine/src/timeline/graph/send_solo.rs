use super::super::strips::{GateRamp, StripSend};
use super::model::{SendSource, TimelineGraph};

impl TimelineGraph {
    pub(crate) fn set_track_direct_output_muted(&mut self, id: usize, muted: bool) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.direct_output_muted = muted;
        if muted && track.solo_gate.level == 0.0 {
            track.direct_output_gate = GateRamp::settled(true);
        }
    }

    pub(crate) fn set_bus_direct_output_muted(&mut self, id: usize, muted: bool) {
        let Some(bus) = self.bus_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        bus.direct_output_muted = muted;
        if muted && bus.solo_gate.level == 0.0 {
            bus.direct_output_gate = GateRamp::settled(true);
        }
    }

    pub(crate) fn set_send_solo_gate(
        &mut self,
        track_id: usize,
        bus_id: usize,
        gated: bool,
        settled: bool,
    ) {
        self.set_strip_send_solo_gate(SendSource::Track(track_id), bus_id, gated, settled);
    }

    pub(crate) fn set_bus_send_solo_gate(
        &mut self,
        source_bus_id: usize,
        bus_id: usize,
        gated: bool,
        settled: bool,
    ) {
        self.set_strip_send_solo_gate(SendSource::Bus(source_bus_id), bus_id, gated, settled);
    }

    fn set_strip_send_solo_gate(
        &mut self,
        source: SendSource,
        bus_id: usize,
        gated: bool,
        settled: bool,
    ) {
        let (solo_gate_settled_shut, sends) = match source {
            SendSource::Track(id) => match self.track_mut(id) {
                Some(track) => (track.solo_gate.level == 0.0, &mut track.sends),
                None => {
                    self.diagnostics.record_unknown_target();
                    return;
                }
            },
            SendSource::Bus(id) => match self.bus_mut(id) {
                Some(bus) => (bus.solo_gate.level == 0.0, &mut bus.sends),
                None => {
                    self.diagnostics.record_unknown_target();
                    return;
                }
            },
        };
        let Some(send) = sends.iter_mut().find(|send| send.bus_id == bus_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        send.solo_gated = gated;
        if settled || (gated && solo_gate_settled_shut) {
            send.solo_gate = GateRamp::settled(gated);
        }
    }

    /// Whether a track send's solo gate is closed.
    pub fn send_is_solo_gated(&self, track_id: usize, bus_id: usize) -> Option<bool> {
        self.track(track_id)?
            .sends
            .iter()
            .find(|send| send.bus_id == bus_id)
            .map(StripSend::is_solo_gated)
    }

    /// Whether a bus send's solo gate is closed.
    pub fn bus_send_is_solo_gated(&self, source_bus_id: usize, bus_id: usize) -> Option<bool> {
        self.bus(source_bus_id)?
            .sends
            .iter()
            .find(|send| send.bus_id == bus_id)
            .map(StripSend::is_solo_gated)
    }
}
