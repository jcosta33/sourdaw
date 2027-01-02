use super::graph::{ChainEntry, DeviceKind, MixNode, RouteTarget, TimelineGraph};
use super::render::sum_into;
use super::strips::{TimelineBus, TimelineTrack};
use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
use crate::plugin_slot::AuxOutputBinding;

/// One auxiliary edge, pre-resolved against the exact activated source layout.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClapAuxReturnRoute {
    pub source_track_id: usize,
    pub source_effect_id: usize,
    pub bus_id: usize,
    pub port_id: u32,
    pub layout: u64,
    pub binding: AuxOutputBinding,
}

impl ClapAuxReturnRoute {
    pub const fn shares_instrument_with(self, other: Self) -> bool {
        self.source_track_id == other.source_track_id
            && self.source_effect_id == other.source_effect_id
            && self.layout == other.layout
    }

    pub const fn has_distinct_destination_and_port(self, other: Self) -> bool {
        self.bus_id != other.bus_id && self.port_id != other.port_id
    }
}

pub type ClapAuxReturnRoutes = [Option<ClapAuxReturnRoute>; 2];

#[derive(Clone, Copy)]
pub(super) struct ActiveClapAuxReturn {
    pub(super) route: ClapAuxReturnRoute,
    pub(super) latency_supported: bool,
    pub(super) activation_invalidated: bool,
}

/// One reserved hold for a CLAP return that needs to meet a later Bus input.
pub(super) struct ClapAuxCompensation {
    pub(super) route: Option<ClapAuxReturnRoute>,
    pub(super) delay: CompensationDelay,
}

impl ClapAuxCompensation {
    pub(super) fn new() -> Self {
        Self {
            route: None,
            delay: CompensationDelay::new(MAX_COMPENSATION_FRAMES),
        }
    }

    pub(super) fn reset(&mut self) {
        self.route = None;
        // Forget the valid history. The next nonzero aim clears its read span.
        self.delay.set_delay(0);
        self.delay.restart_from_silence();
    }

    pub(super) fn aim(&mut self, delayed: Option<(ClapAuxReturnRoute, usize)>) {
        let Some((route, depth)) = delayed else {
            if self.route.is_some() {
                self.reset();
            }
            return;
        };
        if self.route != Some(route) {
            self.reset();
            self.route = Some(route);
        }
        self.delay.set_delay(depth);
    }

    pub(super) fn sum_into_bus(
        &mut self,
        route: ClapAuxReturnRoute,
        returns: &[Option<ActiveClapAuxReturn>; 2],
        buses: &mut [Box<TimelineBus>],
        left: &mut [f32],
        right: &mut [f32],
    ) {
        // The wrapper can invalidate the activation in this span. Drop its
        // buffered samples too, before any of them reach the Bus.
        if !returns
            .iter()
            .flatten()
            .any(|state| state.route == route && !state.activation_invalidated)
        {
            self.reset();
            return;
        }
        let frames = left.len();
        self.delay.run(left, right, frames);
        if let Some(bus) = buses.iter_mut().find(|bus| bus.id == route.bus_id) {
            sum_into(&mut bus.input_left[..frames], left);
            sum_into(&mut bus.input_right[..frames], right);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClapAuxReturnReadiness {
    Ready,
    NeedsLatencyAlignment,
    ActivationInvalidated,
}

const fn clap_aux_readiness(
    state: Option<ActiveClapAuxReturn>,
) -> Option<(usize, ClapAuxReturnReadiness)> {
    let Some(state) = state else {
        return None;
    };
    let readiness = if state.activation_invalidated {
        ClapAuxReturnReadiness::ActivationInvalidated
    } else if state.latency_supported {
        ClapAuxReturnReadiness::Ready
    } else {
        ClapAuxReturnReadiness::NeedsLatencyAlignment
    };
    Some((state.route.bus_id, readiness))
}

/// What one compensation pass asks of the same device table.
///
/// The topology walk belongs to the graph and the devices belong to the
/// scheduler, so the pass borrows the table for the length of one walk exactly
/// as [`DeviceChain`] borrows it for the length of one render. It is one
/// borrow rather than two callbacks because a pass both reads a declared
/// latency and re-aims a generator's line: two closures over one table cannot
/// hold the shared and the exclusive borrow at once.
pub(crate) trait CompensationDevices {
    /// What one device declares, bypassed or not: the pass reads the figure
    /// the slot holds and never the bypass beside it. A hosted plugin's figure
    /// stands through bypass, so an A/B never moves the mix. A body that
    /// declares its own figure may have moved it on the bypass itself
    /// (`ActiveEffect::refresh_declared_latency`), and the slot already holds
    /// the moved figure by the time this pass reads it.
    fn device_latency(&self, effect_id: usize) -> usize;

    /// Aim one generator's input hold at `depth`, and answer whether the
    /// ceiling cut that hold short.
    fn aim_generator(&mut self, effect_id: usize, depth: usize) -> bool;

    /// What a whole chain declares — the figure a strip's output arrives at.
    ///
    /// Every entry counts, generators included: a latent instrument holds the
    /// signal passing through it exactly as a latent effect does, so the
    /// strip's material really does leave the chain that late.
    fn chain_latency(&self, chain: &[ChainEntry]) -> usize {
        chain
            .iter()
            .map(|entry| self.device_latency(entry.effect_id))
            .sum()
    }
}

impl TimelineGraph {
    /// Re-aim every route's compensation delay so that each summing point
    /// receives every contributor at the same latency.
    ///
    /// `devices` answers what one strip's device chain declares and aims the
    /// generators on it; the effects themselves live on the scheduler, so the
    /// graph asks rather than owning either. Bypassed devices count towards a
    /// chain's latency, because a bypassed device keeps its latency — see
    /// [`TimelineTrack`]'s strip order for why a change that shifted alignment
    /// would click.
    ///
    /// `clamped_devices` is the other half of the clamp count this pass
    /// reports: how many devices declare more latency than the ceiling holds,
    /// and so run a dry line cut short. The graph cannot see a declared figure
    /// — only what a chain sums to — and a lone latent strip clamps no route
    /// at all, so a count taken from the route lines alone would report a
    /// perfectly aligned graph while every bypass toggle shifted that strip.
    /// It is a figure handed in rather than one this pass accumulates, so the
    /// total is restated by each pass instead of latched.
    ///
    /// A strip counts once in that total however many of its input's lines the
    /// ceiling cut short: what the count names is a summing point the graph
    /// could not align, and one strip's input is one such point whether its
    /// clips, its generators, or both were held short of it.
    ///
    /// The walk is [`Self::mix_order`], which puts every contributor ahead of
    /// what it feeds, so one pass settles every summing point's depth — a
    /// bus's input, a track's input, the master sum — and a second aims the
    /// delays at it. O(strips + sends + devices), and nothing here allocates:
    /// every buffer it touches was sized on the control thread.
    pub(crate) fn compensate(
        &mut self,
        clamped_devices: usize,
        devices: &mut impl CompensationDevices,
    ) {
        let Self {
            tracks,
            buses,
            mix_order,
            clap_aux_returns,
            clap_aux_compensation,
            track_arrival,
            bus_arrival,
            bus_summing_depth,
            track_summing_depth,
            master_summing_depth,
            diagnostics,
            ..
        } = self;

        let track_count = tracks.len();
        let bus_count = buses.len();
        track_arrival[..track_count].fill(0);
        bus_arrival[..bus_count].fill(0);
        bus_summing_depth[..bus_count].fill(0);
        track_summing_depth[..track_count].fill(0);

        let mut master_depth = 0;
        for node in mix_order.iter() {
            let (arrival, output) = match *node {
                MixNode::Track(index) => {
                    // Everything routed into this track's input has already
                    // been visited, so its own chain starts from the deepest of
                    // them — the law a bus follows, because a track fed by
                    // other strips is the same kind of summing point.
                    let arrival =
                        track_summing_depth[index] + devices.chain_latency(&tracks[index].chain);
                    track_arrival[index] = arrival;
                    for send in &tracks[index].sends {
                        if let Some(bus) = buses.iter().position(|bus| bus.id == send.bus_id) {
                            bus_summing_depth[bus] = bus_summing_depth[bus].max(arrival);
                        }
                    }
                    (arrival, tracks[index].output)
                }
                MixNode::Bus(index) => {
                    let arrival =
                        bus_summing_depth[index] + devices.chain_latency(&buses[index].chain);
                    bus_arrival[index] = arrival;
                    // A bus's send taps its strip where a track's does, after
                    // the chain, so it lands at the arrival the bus's own
                    // output has. The bus it lands on is later in the mix
                    // order, so its depth is still open here.
                    for send in &buses[index].sends {
                        if let Some(bus) = buses.iter().position(|bus| bus.id == send.bus_id) {
                            bus_summing_depth[bus] = bus_summing_depth[bus].max(arrival);
                        }
                    }
                    (arrival, buses[index].output)
                }
            };
            match summing_point(output, tracks, buses) {
                SummingPoint::Master => master_depth = master_depth.max(arrival),
                SummingPoint::Bus(index) => {
                    bus_summing_depth[index] = bus_summing_depth[index].max(arrival);
                }
                SummingPoint::TrackInput(index) => {
                    track_summing_depth[index] = track_summing_depth[index].max(arrival);
                }
            }
        }

        let mut clamped = clamped_devices;
        for index in 0..track_count {
            let arrival = track_arrival[index];
            let monitors_input = tracks[index].monitors_input;
            for send in tracks[index].sends.iter_mut() {
                let hold = if monitors_input {
                    0
                } else {
                    buses
                        .iter()
                        .position(|bus| bus.id == send.bus_id)
                        .map_or(0, |bus| bus_summing_depth[bus].saturating_sub(arrival))
                };
                clamped += usize::from(send.delay.set_delay(hold));
            }

            // This track's own clips start at zero, so they wait the whole
            // depth of what arrives at its input. An instrument on its chain
            // waits that depth plus the latency the chain declares ahead of
            // it, because its material joins where the signal already took
            // that latency. One summing point, so one clamp however many of
            // its lines the ceiling cut short.
            let depth = track_summing_depth[index];
            let mut input_clamped = tracks[index].source_delay.set_delay(depth);
            input_clamped |= aim_chain_generators(&tracks[index].chain, depth, devices);
            clamped += usize::from(input_clamped);

            let output = tracks[index].output;
            let hold = if monitors_input {
                0
            } else {
                hold_for(
                    output,
                    arrival,
                    tracks,
                    buses,
                    bus_summing_depth,
                    track_summing_depth,
                    master_depth,
                )
            };
            clamped += usize::from(tracks[index].output_delay.set_delay(hold));
        }
        for index in 0..bus_count {
            let arrival = bus_arrival[index];
            // Indexed rather than iterated: the bus a send lands on is looked
            // up among the very buses this send's own strip belongs to.
            for send_index in 0..buses[index].sends.len() {
                let destination = buses[index].sends[send_index].bus_id;
                let hold = buses
                    .iter()
                    .position(|bus| bus.id == destination)
                    .map_or(0, |bus| bus_summing_depth[bus].saturating_sub(arrival));
                clamped += usize::from(buses[index].sends[send_index].delay.set_delay(hold));
            }

            // A bus has no clips, so its input hold is the generators on its
            // chain and nothing else — an instrument on a bus is the same
            // contributor a track's is: its input depth plus the latency the
            // chain declares ahead of it.
            let depth = bus_summing_depth[index];
            clamped += usize::from(aim_chain_generators(&buses[index].chain, depth, devices));

            let output = buses[index].output;
            let hold = hold_for(
                output,
                arrival,
                tracks,
                buses,
                bus_summing_depth,
                track_summing_depth,
                master_depth,
            );
            clamped += usize::from(buses[index].output_delay.set_delay(hold));
        }

        let current_delayed_route = clap_aux_compensation.as_ref().and_then(|hold| hold.route);
        let mut delayed = None;
        for state in clap_aux_returns.iter_mut().flatten() {
            let route = state.route;
            state.latency_supported = false;
            let Some(track_index) = tracks
                .iter()
                .position(|track| track.id == route.source_track_id)
            else {
                continue;
            };
            let Some(bus_index) = buses.iter().position(|bus| bus.id == route.bus_id) else {
                continue;
            };
            let chain = &tracks[track_index].chain;
            let Some(generator_index) = chain
                .iter()
                .position(|entry| entry.effect_id == route.source_effect_id)
            else {
                continue;
            };
            // Only arrivals up to and including the tap matter. Latency on
            // an insert downstream of the tap is handled by the usual mix.
            let source_at_zero = track_summing_depth[track_index] == 0
                && chain[..=generator_index]
                    .iter()
                    .all(|entry| devices.device_latency(entry.effect_id) == 0);
            if !source_at_zero || state.activation_invalidated {
                continue;
            }
            let depth = bus_summing_depth[bus_index];
            if depth == 0 {
                state.latency_supported = true;
            } else if depth <= MAX_COMPENSATION_FRAMES
                && (delayed.is_none() || current_delayed_route == Some(route))
            {
                // Keep the already compensated return if another Bus needs
                // the sole hold too. Either zero-depth return still runs direct.
                delayed = Some((route, depth));
            }
        }
        if let Some(compensation) = clap_aux_compensation {
            compensation.aim(delayed);
            for state in clap_aux_returns.iter_mut().flatten() {
                state.latency_supported |= compensation.route == Some(state.route);
            }
        }

        *master_summing_depth = master_depth;
        diagnostics.state_pdc_clamped_routes(clamped);
        diagnostics.state_pdc_max_arrival(
            bus_summing_depth[..bus_count]
                .iter()
                .chain(track_summing_depth[..track_count].iter())
                .copied()
                .fold(master_depth, usize::max),
        );
    }

    pub(crate) const fn clap_aux_return_readiness(
        &self,
    ) -> [Option<(usize, ClapAuxReturnReadiness)>; 2] {
        let [first, second] = self.clap_aux_returns;
        [clap_aux_readiness(first), clap_aux_readiness(second)]
    }
}

/// Aim every generator on one chain at the input its strip sums at, and answer
/// whether the ceiling cut any of those holds short.
///
/// [`run_device_chain`] sums a generator's material at that generator's own
/// index, so what it joins there has already taken the latency every effect
/// ahead of it declares. The hold is therefore that prefix on top of the
/// input's depth: aimed at the depth alone, an instrument spliced behind a
/// latent device would lead the routed-in material it was placed to meet by
/// exactly the latency standing in front of it. Every entry ahead contributes,
/// generators included — a latent instrument holds the signal passing through
/// it like any other device, so one standing in front of another puts its
/// declared latency between that one and the strip's input.
fn aim_chain_generators(
    chain: &[ChainEntry],
    depth: usize,
    devices: &mut impl CompensationDevices,
) -> bool {
    let mut clamped = false;
    let mut prefix = 0;
    for entry in chain {
        if entry.kind == DeviceKind::Generator {
            clamped |= devices.aim_generator(entry.effect_id, depth + prefix);
        }
        prefix += devices.device_latency(entry.effect_id);
    }
    clamped
}

/// Where one route's audio is summed with everything else arriving there.
enum SummingPoint {
    Master,
    /// The named bus's input, by index.
    Bus(usize),
    /// The named track's input, by index. A track fed by other strips is a
    /// group, and its input sums exactly as a bus's does; the track's own clips
    /// are held back to meet what lands there.
    TrackInput(usize),
}

/// Resolve a route target the way [`route_sum`] resolves it, so compensation
/// is computed for the point the audio actually lands on: a target naming no
/// live node falls back to the master sum there, and must fall back here too.
fn summing_point(
    target: RouteTarget,
    tracks: &[Box<TimelineTrack>],
    buses: &[Box<TimelineBus>],
) -> SummingPoint {
    match target {
        RouteTarget::Master => SummingPoint::Master,
        RouteTarget::Track(id) => tracks
            .iter()
            .position(|track| track.id == id)
            .map_or(SummingPoint::Master, SummingPoint::TrackInput),
        RouteTarget::Bus(id) => buses
            .iter()
            .position(|bus| bus.id == id)
            .map_or(SummingPoint::Master, SummingPoint::Bus),
    }
}

/// Frames a contributor arriving at `arrival` must be held back so it meets
/// the rest of `target`'s sources.
#[allow(clippy::too_many_arguments)]
fn hold_for(
    target: RouteTarget,
    arrival: usize,
    tracks: &[Box<TimelineTrack>],
    buses: &[Box<TimelineBus>],
    bus_summing_depth: &[usize],
    track_summing_depth: &[usize],
    master_depth: usize,
) -> usize {
    match summing_point(target, tracks, buses) {
        SummingPoint::Master => master_depth.saturating_sub(arrival),
        SummingPoint::Bus(index) => bus_summing_depth[index].saturating_sub(arrival),
        SummingPoint::TrackInput(index) => track_summing_depth[index].saturating_sub(arrival),
    }
}
