use super::super::automation::RampedParam;
use super::super::compensation::{ActiveClapAuxReturn, ClapAuxReturnRoute, ClapAuxReturnRoutes};
use super::super::strips::{GateRamp, StripSend, TimelineBus, TimelineTrack};
use super::model::{
    visit_route_target, ChainEntry, DetectorRoute, DeviceKind, MixNode, RouteTarget, SendSource,
    SendTap, TimelineGraph,
};
use crate::pdc::CompensationDelay;

impl TimelineGraph {
    /// Take ownership of a track, or hand it straight back when the id is
    /// taken or the graph is full — the caller retires what comes back rather
    /// than dropping it on the callback.
    pub(crate) fn add_track(&mut self, track: Box<TimelineTrack>) -> Option<Box<TimelineTrack>> {
        if self.tracks.iter().any(|existing| existing.id == track.id) {
            self.diagnostics.record_id_collision();
            return Some(track);
        }
        if self.tracks.len() == self.tracks.capacity() {
            self.diagnostics.record_capacity_refusal();
            return Some(track);
        }

        self.tracks.push(track);
        let _ = self.rebuild_mix_order();
        None
    }

    pub(crate) fn remove_track(&mut self, id: usize) -> Option<Box<TimelineTrack>> {
        let Some(index) = self.tracks.iter().position(|track| track.id == id) else {
            self.diagnostics.record_unknown_target();
            return None;
        };

        let track = self.tracks.remove(index);
        self.windowed_clips -= track
            .clips
            .iter()
            .filter(|clip| clip.has_windowed_source())
            .count();
        if self.detector_route.is_some_and(|route| {
            let strip = RouteTarget::Track(id);
            route.source == strip || route.target == strip
        }) {
            self.detector_route = None;
        }
        self.forget_clap_aux_returns(|route| route.source_track_id == id);
        let _ = self.rebuild_mix_order();
        Some(track)
    }

    pub(crate) fn add_bus(&mut self, bus: Box<TimelineBus>) -> Option<Box<TimelineBus>> {
        if self.buses.iter().any(|existing| existing.id == bus.id) {
            self.diagnostics.record_id_collision();
            return Some(bus);
        }
        if self.buses.len() == self.buses.capacity() {
            self.diagnostics.record_capacity_refusal();
            return Some(bus);
        }

        self.buses.push(bus);
        let _ = self.rebuild_mix_order();
        None
    }

    pub(crate) fn remove_bus(&mut self, id: usize) -> Option<Box<TimelineBus>> {
        let Some(index) = self.buses.iter().position(|bus| bus.id == id) else {
            self.diagnostics.record_unknown_target();
            return None;
        };

        let bus = self.buses.remove(index);
        if self.detector_route.is_some_and(|route| {
            let strip = RouteTarget::Bus(id);
            route.source == strip || route.target == strip
        }) {
            self.detector_route = None;
        }
        self.forget_clap_aux_returns(|route| route.bus_id == id);
        let _ = self.rebuild_mix_order();
        Some(bus)
    }

    fn forget_clap_aux_returns(
        &mut self,
        mut removed: impl FnMut(ClapAuxReturnRoute) -> bool,
    ) -> bool {
        let mut changed = false;
        for state in &mut self.clap_aux_returns {
            if state.is_some_and(|active| removed(active.route)) {
                *state = None;
                changed = true;
            }
        }
        if changed {
            self.reset_detached_clap_aux_compensation();
        }
        changed
    }

    fn reset_detached_clap_aux_compensation(&mut self) {
        let Some(compensation) = &mut self.clap_aux_compensation else {
            return;
        };
        if compensation.route.is_some_and(|route| {
            !self
                .clap_aux_returns
                .iter()
                .flatten()
                .any(|state| state.route == route)
        }) {
            compensation.reset();
        }
    }

    pub(crate) fn clear_clap_aux_return_for_effect(&mut self, effect_id: usize) {
        if self.forget_clap_aux_returns(|route| route.source_effect_id == effect_id) {
            let _ = self.rebuild_mix_order();
        }
    }

    pub(crate) fn set_clap_aux_returns(&mut self, routes: ClapAuxReturnRoutes) {
        if let [Some(first), Some(second)] = routes {
            if !first.shares_instrument_with(second)
                || !first.has_distinct_destination_and_port(second)
            {
                self.diagnostics.record_id_collision();
                return;
            }
        }
        for route in routes.into_iter().flatten() {
            let source = self.strip_chain(RouteTarget::Track(route.source_track_id));
            let bus = self.strip_chain(RouteTarget::Bus(route.bus_id));
            if bus.is_none()
                || !source.is_some_and(|chain| {
                    chain.iter().any(|entry| {
                        entry.effect_id == route.source_effect_id
                            && entry.kind == DeviceKind::Generator
                    })
                })
            {
                self.diagnostics.record_unknown_target();
                return;
            }
        }

        let previous = self.clap_aux_returns;
        self.clap_aux_returns = routes.map(|route| {
            route.map(|route| {
                previous
                    .into_iter()
                    .flatten()
                    .find(|active| active.route == route)
                    .unwrap_or(ActiveClapAuxReturn {
                        route,
                        latency_supported: false,
                        activation_invalidated: false,
                    })
            })
        });
        if !self.rebuild_mix_order() {
            self.clap_aux_returns = previous;
            self.diagnostics.record_routing_cycle_refused();
            let _ = self.rebuild_mix_order();
        }
        self.reset_detached_clap_aux_compensation();
    }

    pub(crate) fn clear_detector_for_effect(&mut self, effect_id: usize) {
        if self
            .detector_route
            .is_some_and(|route| route.effect_id == effect_id)
        {
            self.set_detector_route(None);
        }
    }

    pub(crate) fn set_detector_route(&mut self, route: Option<DetectorRoute>) {
        if let Some(route) = route {
            if self.detector_route.is_some() {
                self.diagnostics.record_id_collision();
                return;
            }
            let source = self.strip_chain(route.source);
            let target = self
                .strip_chain(route.target)
                .and_then(|chain| chain.first());
            if !source.is_some_and(<[_]>::is_empty)
                || !target.is_some_and(|entry| {
                    entry.effect_id == route.effect_id && entry.kind == DeviceKind::Effect
                })
            {
                self.diagnostics.record_unknown_target();
                return;
            }
        }
        let previous = std::mem::replace(&mut self.detector_route, route);
        if !self.rebuild_mix_order() {
            self.detector_route = previous;
            self.diagnostics.record_routing_cycle_refused();
            let _ = self.rebuild_mix_order();
        }
    }

    fn strip_chain(&self, target: RouteTarget) -> Option<&[ChainEntry]> {
        match target {
            RouteTarget::Master => None,
            RouteTarget::Track(id) => self
                .tracks
                .iter()
                .find(|track| track.id == id)
                .map(|track| track.chain.as_slice()),
            RouteTarget::Bus(id) => self
                .buses
                .iter()
                .find(|bus| bus.id == id)
                .map(|bus| bus.chain.as_slice()),
        }
    }

    pub(crate) fn set_track_output(&mut self, id: usize, target: RouteTarget) {
        let Some(index) = self.tracks.iter().position(|track| track.id == id) else {
            self.diagnostics.record_unknown_target();
            return;
        };

        let previous = self.tracks[index].output;
        self.tracks[index].output = target;
        if !self.rebuild_mix_order() {
            self.tracks[index].output = previous;
            self.diagnostics.record_routing_cycle_refused();
            let _ = self.rebuild_mix_order();
        }
    }

    pub(crate) fn set_bus_output(&mut self, id: usize, target: RouteTarget) {
        let Some(index) = self.buses.iter().position(|bus| bus.id == id) else {
            self.diagnostics.record_unknown_target();
            return;
        };

        let previous = self.buses[index].output;
        self.buses[index].output = target;
        if !self.rebuild_mix_order() {
            self.buses[index].output = previous;
            self.diagnostics.record_routing_cycle_refused();
            let _ = self.rebuild_mix_order();
        }
    }

    pub(crate) fn set_track_input_monitoring(&mut self, id: usize, enabled: bool) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.monitors_input = enabled;
    }

    pub(crate) fn release_track_input_carrier(&mut self, id: usize) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.monitors_input = false;
        track.owns_source = false;
    }

    pub(crate) fn set_track_mute(&mut self, id: usize, muted: bool) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.muted = muted;
    }

    /// Open or close a track's pre-fader solo gate. Independent of the mute for
    /// the reason given on [`TimelineTrack`]. This is an explicit gate answer,
    /// so the engine keeps it rather than deriving a new one from raw solo state.
    pub(crate) fn set_track_solo_gate(&mut self, id: usize, gated: bool) {
        let Some(track) = self.track_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        track.solo_gated = gated;
        track.solo_gate_authoritative = true;
    }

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

    pub(crate) fn set_bus_mute(&mut self, id: usize, muted: bool) {
        let Some(bus) = self.bus_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        bus.muted = muted;
    }

    /// Open or close a bus's pre-fader solo gate, on the same contract as
    /// [`TimelineGraph::set_track_solo_gate`].
    pub(crate) fn set_bus_solo_gate(&mut self, id: usize, gated: bool) {
        let Some(bus) = self.bus_mut(id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        bus.solo_gated = gated;
        bus.solo_gate_authoritative = true;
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

    /// Whether any chain in the graph — on a track or on a bus — already holds
    /// this effect.
    ///
    /// An effect belongs to exactly one chain. One instance spliced into two
    /// would run its state over two unrelated streams interleaved, and the
    /// effect's single-valued placement could only ever name one of the two
    /// claimants, so the second claim is refused wherever it comes from.
    fn effect_is_claimed(&self, effect_id: usize) -> bool {
        let claims = |chain: &[ChainEntry]| chain.iter().any(|entry| entry.effect_id == effect_id);
        self.tracks.iter().any(|track| claims(&track.chain))
            || self.buses.iter().any(|bus| claims(&bus.chain))
    }

    /// Returns whether the chain took the effect, so the caller only claims an
    /// effect the chain accepted.
    pub(crate) fn insert_track_device(
        &mut self,
        track_id: usize,
        entry: ChainEntry,
        index: usize,
    ) -> bool {
        let Some(target) = self.tracks.iter().position(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return false;
        };
        if self.effect_is_claimed(entry.effect_id) {
            self.diagnostics.record_id_collision();
            return false;
        }

        let track = &mut self.tracks[target];
        if track.chain.len() == track.chain.capacity() {
            self.diagnostics.record_capacity_refusal();
            return false;
        }

        track.chain.insert(index.min(track.chain.len()), entry);
        true
    }

    pub(crate) fn remove_track_device(&mut self, track_id: usize, effect_id: usize) -> bool {
        let Some(track) = self.tracks.iter_mut().find(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return false;
        };
        let Some(index) = track
            .chain
            .iter()
            .position(|entry| entry.effect_id == effect_id)
        else {
            self.diagnostics.record_unknown_target();
            return false;
        };

        track.chain.remove(index);
        self.clear_detector_for_effect(effect_id);
        true
    }

    /// Splice an effect into a bus's chain, on the same contract as
    /// [`TimelineGraph::insert_track_device`] — including the single-claim
    /// rule, which spans tracks and buses alike.
    pub(crate) fn insert_bus_device(
        &mut self,
        bus_id: usize,
        entry: ChainEntry,
        index: usize,
    ) -> bool {
        let Some(target) = self.buses.iter().position(|bus| bus.id == bus_id) else {
            self.diagnostics.record_unknown_target();
            return false;
        };
        if self.effect_is_claimed(entry.effect_id) {
            self.diagnostics.record_id_collision();
            return false;
        }

        let bus = &mut self.buses[target];
        if bus.chain.len() == bus.chain.capacity() {
            self.diagnostics.record_capacity_refusal();
            return false;
        }

        bus.chain.insert(index.min(bus.chain.len()), entry);
        true
    }

    pub(crate) fn remove_bus_device(&mut self, bus_id: usize, effect_id: usize) -> bool {
        let Some(bus) = self.buses.iter_mut().find(|bus| bus.id == bus_id) else {
            self.diagnostics.record_unknown_target();
            return false;
        };
        let Some(index) = bus
            .chain
            .iter()
            .position(|entry| entry.effect_id == effect_id)
        else {
            self.diagnostics.record_unknown_target();
            return false;
        };

        bus.chain.remove(index);
        self.clear_detector_for_effect(effect_id);
        true
    }

    /// Take ownership of a send's compensation delay, or hand it straight back
    /// when the send is refused — the caller retires what comes back rather
    /// than dropping it on the callback.
    pub(crate) fn add_send(
        &mut self,
        track_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    ) -> Option<Box<CompensationDelay>> {
        self.add_strip_send(SendSource::Track(track_id), bus_id, tap, level, delay)
    }

    /// Add a send from one bus into another, on the contract
    /// [`TimelineGraph::add_send`] gives a track's — including the cycle
    /// refusal, which sees bus sends and track sends as the same kind of edge.
    pub(crate) fn add_bus_send(
        &mut self,
        source_bus_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    ) -> Option<Box<CompensationDelay>> {
        self.add_strip_send(SendSource::Bus(source_bus_id), bus_id, tap, level, delay)
    }

    fn add_strip_send(
        &mut self,
        source: SendSource,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    ) -> Option<Box<CompensationDelay>> {
        let Some(sends) = self.sends_mut(source) else {
            self.diagnostics.record_unknown_target();
            return Some(delay);
        };
        if sends.iter().any(|send| send.bus_id == bus_id) {
            self.diagnostics.record_id_collision();
            return Some(delay);
        }
        if sends.len() == sends.capacity() {
            self.diagnostics.record_capacity_refusal();
            return Some(delay);
        }

        sends.push(StripSend {
            bus_id,
            tap,
            level: RampedParam::new(level),
            solo_gated: false,
            solo_gate: GateRamp::settled(false),
            bus_missing: false,
            delay,
        });
        if self.rebuild_mix_order() {
            return None;
        }

        let refused = self
            .sends_mut(source)
            .and_then(Vec::pop)
            .map(|send| send.delay);
        self.diagnostics.record_routing_cycle_refused();
        let _ = self.rebuild_mix_order();
        refused
    }

    /// Take a send out of a track and hand its compensation delay back for
    /// retirement.
    pub(crate) fn remove_send(
        &mut self,
        track_id: usize,
        bus_id: usize,
    ) -> Option<Box<CompensationDelay>> {
        self.remove_strip_send(SendSource::Track(track_id), bus_id)
    }

    /// Take a send out of a bus, on the contract
    /// [`TimelineGraph::remove_send`] gives a track's.
    pub(crate) fn remove_bus_send(
        &mut self,
        source_bus_id: usize,
        bus_id: usize,
    ) -> Option<Box<CompensationDelay>> {
        self.remove_strip_send(SendSource::Bus(source_bus_id), bus_id)
    }

    fn remove_strip_send(
        &mut self,
        source: SendSource,
        bus_id: usize,
    ) -> Option<Box<CompensationDelay>> {
        let Some(sends) = self.sends_mut(source) else {
            self.diagnostics.record_unknown_target();
            return None;
        };
        let Some(index) = sends.iter().position(|send| send.bus_id == bus_id) else {
            self.diagnostics.record_unknown_target();
            return None;
        };

        let removed = sends.remove(index);
        let _ = self.rebuild_mix_order();
        Some(removed.delay)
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

    pub(super) fn sends_mut(&mut self, source: SendSource) -> Option<&mut Vec<StripSend>> {
        match source {
            SendSource::Track(id) => self.track_mut(id).map(|track| &mut track.sends),
            SendSource::Bus(id) => self.bus_mut(id).map(|bus| &mut bus.sends),
        }
    }

    /// The tap a send takes its signal from, for callers proving the strip
    /// order rather than inferring it from a mix.
    pub fn send_tap(&self, track_id: usize, bus_id: usize) -> Option<SendTap> {
        self.track(track_id)?
            .sends
            .iter()
            .find(|send| send.bus_id == bus_id)
            .map(|send| send.tap)
    }

    /// The tap a bus's send takes its signal from. See [`Self::send_tap`].
    pub fn bus_send_tap(&self, source_bus_id: usize, bus_id: usize) -> Option<SendTap> {
        self.bus(source_bus_id)?
            .sends
            .iter()
            .find(|send| send.bus_id == bus_id)
            .map(|send| send.tap)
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

    pub(in crate::timeline) fn track_mut(&mut self, id: usize) -> Option<&mut TimelineTrack> {
        self.tracks
            .iter_mut()
            .find(|track| track.id == id)
            .map(|track| &mut **track)
    }

    pub(in crate::timeline) fn bus_mut(&mut self, id: usize) -> Option<&mut TimelineBus> {
        self.buses
            .iter_mut()
            .find(|bus| bus.id == id)
            .map(|bus| &mut **bus)
    }

    /// Rebuild the shared render order. Returns `false` when the routing graph
    /// contains a cycle — output edges and send edges both count, because a
    /// send into a bus that feeds this track is the same loop as routing the
    /// output there. The ready queue is FIFO and sources are enqueued in
    /// insertion order (tracks, then buses), so an acyclic graph without a
    /// bus → track edge keeps the previous two-phase sequence. A bus → track
    /// edge breaks that guarantee: the destination strip must still accept
    /// input when the bus renders, which an insertion-ordered tracks-then-buses
    /// walk cannot provide because every track has already run its chain.
    fn rebuild_mix_order(&mut self) -> bool {
        let mut order = std::mem::take(&mut self.mix_order);
        let mut in_degree = std::mem::take(&mut self.mix_in_degree);
        let mut ready = std::mem::take(&mut self.mix_ready);
        order.clear();
        in_degree.clear();
        ready.clear();

        let track_count = self.tracks.len();
        let count = track_count + self.buses.len();
        in_degree.resize(count, 0);

        for node in 0..count {
            self.for_each_successor(node, track_count, |dest| {
                in_degree[dest] += 1;
            });
        }
        for (node, &degree) in in_degree.iter().enumerate().take(count) {
            if degree == 0 {
                ready.push(node);
            }
        }

        let mut head = 0usize;
        while head < ready.len() {
            let node = ready[head];
            head += 1;
            order.push(if node < track_count {
                MixNode::Track(node)
            } else {
                MixNode::Bus(node - track_count)
            });
            self.for_each_successor(node, track_count, |dest| {
                in_degree[dest] -= 1;
                if in_degree[dest] == 0 {
                    ready.push(dest);
                }
            });
        }

        let acyclic = order.len() == count;
        self.mix_order = order;
        self.mix_in_degree = in_degree;
        self.mix_ready = ready;
        acyclic
    }

    /// Every strip `node` feeds: its output, each bus one of its sends lands on,
    /// and the strip receiving its detector signal. A bus's sends are edges
    /// exactly as a track's are, so a send
    /// from a bus into a bus that already feeds it is refused as a cycle by the
    /// same walk, and the bus it lands on is ordered after it.
    fn for_each_successor(&self, node: usize, track_count: usize, mut visit: impl FnMut(usize)) {
        let (strip, output, sends) = if node < track_count {
            let track = &self.tracks[node];
            (RouteTarget::Track(track.id), track.output, &track.sends)
        } else {
            let bus = &self.buses[node - track_count];
            (RouteTarget::Bus(bus.id), bus.output, &bus.sends)
        };
        if let Some(route) = self.detector_route.filter(|route| strip == route.source) {
            visit_route_target(
                route.target,
                &self.tracks,
                &self.buses,
                track_count,
                &mut visit,
            );
        }
        for route in self
            .clap_aux_returns
            .iter()
            .flatten()
            .map(|state| state.route)
            .filter(|route| strip == RouteTarget::Track(route.source_track_id))
        {
            visit_route_target(
                RouteTarget::Bus(route.bus_id),
                &self.tracks,
                &self.buses,
                track_count,
                &mut visit,
            );
        }
        visit_route_target(output, &self.tracks, &self.buses, track_count, &mut visit);
        for send in sends {
            visit_route_target(
                RouteTarget::Bus(send.bus_id),
                &self.tracks,
                &self.buses,
                track_count,
                &mut visit,
            );
        }
    }
}
