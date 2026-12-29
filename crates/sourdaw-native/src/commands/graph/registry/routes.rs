use super::super::device::DetectorTarget;
use super::state::GraphRegistry;
use super::strips::{StripEntry, StripOutput};
use crate::commands::graph_refusals::GraphRefusal;
use daw_engine::timeline::{ClapAuxReturnRoute, MAX_TIMELINE_BUSES, MAX_TIMELINE_TRACKS};
use std::collections::HashSet;

#[derive(Clone, Debug)]
pub(in crate::commands::graph) struct AdmittedDetectorRoute {
    pub(in crate::commands::graph) source_strip_id: String,
    pub(in crate::commands::graph) target: DetectorTarget,
}

#[derive(Clone, Copy, Debug)]
pub(in crate::commands::graph) struct AdmittedClapAuxReturn {
    pub(in crate::commands::graph) route: ClapAuxReturnRoute,
    pub(in crate::commands::graph) connected_batch: u64,
}

pub(in crate::commands::graph) type AdmittedClapAuxReturns = [Option<AdmittedClapAuxReturn>; 2];

impl GraphRegistry {
    /// Whether routing `from` at `target` closes a cycle, walking outputs,
    /// sends and the detector edge. The engine refuses cycles too,
    /// but its refusal is a counted drop on the audio thread; the contract
    /// demands the *batch* refuse instead, so the walk happens here first.
    pub(in crate::commands::graph) fn would_cycle(
        &self,
        from: &StripEntry,
        target: StripOutput,
    ) -> bool {
        let mut stack = vec![target];
        let mut seen = HashSet::new();
        let limit = MAX_TIMELINE_TRACKS + MAX_TIMELINE_BUSES;
        while let Some(current) = stack.pop() {
            let next_native = match current {
                StripOutput::Master => continue,
                StripOutput::Track(native_id) | StripOutput::Bus(native_id) => native_id,
            };
            if next_native == from.native_id {
                return true;
            }
            if !seen.insert(next_native) {
                continue;
            }
            if seen.len() > limit {
                return true;
            }
            let Some(next) = self
                .strips
                .values()
                .find(|entry| entry.native_id == next_native)
            else {
                continue;
            };
            stack.push(next.output);
            if let Some(route) = &self.detector_route {
                if self
                    .strips
                    .get(&route.source_strip_id)
                    .is_some_and(|source| source.native_id == next_native)
                {
                    if let Some(target) = self
                        .devices
                        .get(&route.target.device_id)
                        .and_then(|device| self.strips.get(&device.strip_id))
                    {
                        stack.push(target.route_target());
                    }
                }
            }
            for route in self
                .clap_aux_returns
                .iter()
                .flatten()
                .map(|edge| edge.route)
                .filter(|route| route.source_track_id == next_native)
            {
                stack.push(StripOutput::Bus(route.bus_id));
            }
            // A bus's sends are edges exactly as a track's are.
            for bus_id in &next.send_bus_ids {
                let Some(bus) = self.strips.get(bus_id) else {
                    continue;
                };
                stack.push(StripOutput::Bus(bus.native_id));
            }
        }
        false
    }

    /// Prove zero arrival independently on both sides of the detector. A
    /// device anywhere upstream could start declaring latency after admission.
    /// Check both programme fan-ins and the source strip's own chain.
    pub(in crate::commands::graph) fn validate_detector_arrival(&self) -> Result<(), GraphRefusal> {
        let Some(route) = &self.detector_route else {
            return Ok(());
        };
        let source = self
            .strips
            .get(&route.source_strip_id)
            .ok_or(GraphRefusal::DetectorEndpoint)?;
        let device = self
            .devices
            .get(&route.target.device_id)
            .ok_or(GraphRefusal::DetectorEndpoint)?;
        let target = self
            .strips
            .get(&device.strip_id)
            .ok_or(GraphRefusal::DetectorEndpoint)?;
        if target.device_ids.first() != Some(&route.target.device_id) {
            return Err(GraphRefusal::DetectorArrival);
        }

        let mut pending = vec![source, target];
        let mut visited = HashSet::new();
        while let Some(strip) = pending.pop() {
            if !visited.insert(strip.native_id) {
                continue;
            }
            if self.input_monitor_tracks.contains(&strip.native_id) {
                return Err(GraphRefusal::DetectorScheduledOnly);
            }
            if strip.native_id != target.native_id && !strip.device_ids.is_empty() {
                return Err(GraphRefusal::DetectorArrival);
            }
            for upstream in self.strips.values() {
                let sends_here = upstream
                    .send_bus_ids
                    .iter()
                    .filter_map(|id| self.strips.get(id))
                    .any(|bus| bus.native_id == strip.native_id);
                if upstream.output == strip.route_target() || sends_here {
                    pending.push(upstream);
                }
            }
        }
        Ok(())
    }

    pub(crate) fn clear_clap_aux_return_for_effect(&mut self, effect_id: usize) {
        for route in &mut self.clap_aux_returns {
            if route.is_some_and(|edge| edge.route.source_effect_id == effect_id) {
                *route = None;
            }
        }
    }

    pub(crate) fn clear_detector_for_effect(&mut self, effect_id: usize) {
        if self
            .detector_route
            .as_ref()
            .is_some_and(|route| route.target.engine_plugin_id == effect_id)
        {
            self.detector_route = None;
        }
    }
}
