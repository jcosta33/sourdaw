use super::automation::RampedParam;
use super::clips::LoopPass;
use super::compensation::ActiveClapAuxReturn;
use super::diagnostics::TimelineRtDiagnostics;
use super::graph::{
    ChainEntry, DetectorRoute, DeviceKind, MixNode, RouteTarget, SendTap, TimelineGraph,
    MAX_TIMELINE_TRACKS,
};
use super::strips::{MonitorInput, StripSend, TimelineBus, TimelineTrack};
use super::MasterFader;
use crate::plugin_slot::{ClapAuxOutput, ClapAuxOutputs, DetectorInput};
use crate::scheduler::StripPeak;

pub(crate) struct GeneratorMix<'a> {
    pub scratch_left: &'a mut [f32],
    pub scratch_right: &'a mut [f32],
    pub left: &'a mut [f32],
    pub right: &'a mut [f32],
}

/// What a track's device chain is run through.
///
/// The effects live in the scheduler's id-addressed table alongside their
/// bridges and their MIDI state, so the graph asks for one to be run rather
/// than owning it.
pub(crate) trait DeviceChain {
    /// Run one effect over the chain signal, which it transforms in place.
    fn run_device(
        &mut self,
        effect_id: usize,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
        detector: Option<DetectorInput<'_>>,
    );

    /// Run one generator: it produces its own material into the cleared
    /// scratch pair the caller sums in, and holds the chain signal passing
    /// through it by whatever latency it declares.
    ///
    /// A generator is handed both pairs because it stands on both sides of the
    /// fan-in. An instrument declaring latency emits its events that many
    /// frames late, so everything else on the strip has to leave the device
    /// that late too — otherwise the strip's own clips would arrive ahead of
    /// the figure the chain declares and ahead of every sibling held to meet
    /// it. Running the generator over `left` / `right` instead would erase
    /// that signal, which is why the two passes are separate rather than one.
    fn run_generator(
        &mut self,
        effect_id: usize,
        mix: GeneratorMix<'_>,
        frames: usize,
        auxiliary: ClapAuxOutputs<'_>,
    );
}

impl TimelineGraph {
    /// Fence outstanding source requests at a scheduler discontinuity.
    pub(crate) fn advance_window_playback_epoch(&mut self) {
        self.window_playback_epoch = self.window_playback_epoch.wrapping_add(1);
    }

    /// A seam at the end of a render span can be serviced before the next
    /// callback even though this callback has no samples after the seam.
    pub(crate) fn prime_windowed_clips(&mut self, block_start: u64, frames: usize, pass: LoopPass) {
        if self.windowed_clips != 0 {
            for track in self.tracks.iter_mut().filter(|track| track.owns_source) {
                for clip in &mut track.clips {
                    clip.prime_windows(block_start, frames, pass, self.window_playback_epoch);
                }
            }
        }
    }

    /// Render one block of the timeline, summing the master output into
    /// `master_left` / `master_right`.
    ///
    /// `block_start` is the absolute timeline frame of the block's first
    /// sample, which is what makes clip starts and parameter stamps land on
    /// the sample they name rather than at a block boundary.
    ///
    /// `render_clips` is false while the transport is not playing. The
    /// playhead stands still then, so a clip under it would re-render the same
    /// span every callback — a buffer-length loop, and one its pre-fader sends
    /// would keep pumping into the buses. Every other stage still runs on a
    /// stopped transport: the device chains, the sends, the buses and the
    /// master sum drain the tails of what was already sounding, which is what
    /// a stopped transport does in any DAW.
    ///
    /// `pass` is the loop pass the block belongs to; a clip scoped to other
    /// passes ([`ClipPassScope`]) stays silent in it.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn render_on_pass(
        &mut self,
        block_start: u64,
        frames: usize,
        clip_pass: Option<LoopPass>,
        monitor: Option<MonitorInput<'_>>,
        devices: &mut impl DeviceChain,
        master_left: &mut [f32],
        master_right: &mut [f32],
    ) {
        if clip_pass.is_none() && self.windowed_clips != 0 {
            for track in &mut self.tracks {
                for clip in &mut track.clips {
                    clip.idle_windows(self.window_playback_epoch);
                }
            }
        }
        let Self {
            tracks,
            buses,
            mix_order,
            detector_route,
            clap_aux_returns,
            clap_aux_compensation,
            detector_scratch,
            scratch_left,
            scratch_right,
            generator_left,
            generator_right,
            send_left,
            send_right,
            source_left,
            source_right,
            window_playback_epoch,
            diagnostics,
            ..
        } = self;

        let detector_scratch = if detector_route.is_some() {
            &mut detector_scratch[..frames]
        } else {
            &mut []
        };
        detector_scratch.fill(0.0);

        for track in tracks.iter_mut() {
            if let Some(input) = monitor.as_ref().filter(|_| track.monitors_input) {
                track.input_left[..frames].copy_from_slice(input.left);
                track.input_right[..frames].copy_from_slice(input.right);
            } else {
                track.clear_input(frames);
            }
        }
        for bus in buses.iter_mut() {
            bus.clear_input(frames);
        }

        for node in mix_order.iter() {
            match *node {
                MixNode::Track(index) => {
                    let left = &mut scratch_left[..frames];
                    let right = &mut scratch_right[..frames];

                    {
                        let track = &mut tracks[index];
                        left.copy_from_slice(&track.input_left[..frames]);
                        right.copy_from_slice(&track.input_right[..frames]);
                        if track.owns_source {
                            render_track_source(
                                track,
                                block_start,
                                frames,
                                clip_pass,
                                *window_playback_epoch,
                                left,
                                right,
                                &mut source_left[..frames],
                                &mut source_right[..frames],
                            );
                        }
                    }

                    let track_id = tracks[index].id;
                    let target = RouteTarget::Track(track_id);
                    let delayed = clap_aux_compensation.as_mut().and_then(|hold| {
                        hold.route
                            .filter(|route| route.source_track_id == track_id)
                            .map(|route| (hold, route))
                    });
                    // The track's send taps use this pair only after the device chain.
                    let scratch = delayed.as_ref().map(|(_, route)| {
                        let left = &mut send_left[..frames];
                        let right = &mut send_right[..frames];
                        left.fill(0.0);
                        right.fill(0.0);
                        ClapAuxScratch {
                            bus_id: route.bus_id,
                            left,
                            right,
                        }
                    });
                    let auxiliary =
                        clap_aux_destinations(clap_aux_returns, buses, track_id, frames, scratch);
                    run_device_chain(
                        &tracks[index].chain,
                        devices,
                        frames,
                        GeneratorMix {
                            scratch_left: &mut generator_left[..frames],
                            scratch_right: &mut generator_right[..frames],
                            left,
                            right,
                        },
                        detector_route
                            .filter(|route| route.target == target)
                            .map(|route| (route, &*detector_scratch)),
                        auxiliary,
                    );
                    if let Some((hold, route)) = delayed {
                        hold.sum_into_bus(
                            route,
                            clap_aux_returns,
                            buses,
                            &mut send_left[..frames],
                            &mut send_right[..frames],
                        );
                    }

                    {
                        let track = &mut tracks[index];
                        // Solo-in-place, ahead of both send taps. Placed with the mute
                        // instead, every track the engineer is not listening to would
                        // go on feeding its pre-fader send into the return buses. See
                        // `TimelineTrack`. The gate declicks rather than stepping:
                        // the send sees the glide, exactly as the web engine's
                        // `preFaderTap` does.
                        let solo_engaged = track.solo_gated;
                        track.solo_gate.run(solo_engaged, left, right);
                        run_sends(
                            &mut track.sends,
                            SendTap::PreFader,
                            buses,
                            block_start,
                            frames,
                            left,
                            right,
                            &mut send_left[..frames],
                            &mut send_right[..frames],
                            diagnostics,
                        );
                        apply_gain(
                            &mut track.gain,
                            block_start,
                            frames,
                            left,
                            right,
                            diagnostics,
                        );
                        let muted = track.muted;
                        track.mute_gate.run(muted, left, right);
                        apply_pan(
                            &mut track.pan,
                            block_start,
                            frames,
                            left,
                            right,
                            diagnostics,
                        );
                        run_sends(
                            &mut track.sends,
                            SendTap::PostFader,
                            buses,
                            block_start,
                            frames,
                            left,
                            right,
                            &mut send_left[..frames],
                            &mut send_right[..frames],
                            diagnostics,
                        );
                        // Last on the strip, after the post-fader tap: the
                        // sends carry their own compensation, and only what
                        // leaves for the summing point is held back here.
                        //
                        // Run on every block this strip renders, whether or
                        // not it holds: nothing above skips the line — mute
                        // and solo hand it silence or the glide toward it,
                        // never nothing — so the ring keeps pace with the
                        // strip.
                        if let Some(route) = detector_route.filter(|route| route.source == target) {
                            route.tap(left, right, detector_scratch);
                        }
                        track.output_delay.run(left, right, frames);
                        // What this strip hands its route, after the fader,
                        // pan, mute and output delay above — the same pair
                        // `route_sum` is about to sum. Folded into this
                        // callback's running peak rather than replacing it,
                        // because a callback can render this track over
                        // several chunks.
                        track.callback_peak = track.callback_peak.max(pair_peak(left, right));
                    }

                    route_sum(
                        tracks[index].output,
                        tracks,
                        buses,
                        frames,
                        left,
                        right,
                        master_left,
                        master_right,
                    );
                }
                MixNode::Bus(index) => {
                    let left = &mut scratch_left[..frames];
                    let right = &mut scratch_right[..frames];

                    {
                        let bus = &mut buses[index];
                        left.copy_from_slice(&bus.input_left[..frames]);
                        right.copy_from_slice(&bus.input_right[..frames]);
                    }

                    // The bus's inserts run over its summed input and ahead of its
                    // fader, which is where a track's chain sits on its own strip.
                    let target = RouteTarget::Bus(buses[index].id);
                    run_device_chain(
                        &buses[index].chain,
                        devices,
                        frames,
                        GeneratorMix {
                            scratch_left: &mut generator_left[..frames],
                            scratch_right: &mut generator_right[..frames],
                            left,
                            right,
                        },
                        detector_route
                            .filter(|route| route.target == target)
                            .map(|route| (route, &*detector_scratch)),
                        None,
                    );

                    // Solo-in-place, ahead of both send taps, matching the
                    // track law. The gate declicks like a track's.
                    let solo_engaged = buses[index].solo_gated;
                    buses[index].solo_gate.run(solo_engaged, left, right);

                    // The sends land on other buses in this same slice, so
                    // they are held apart from it while they run. Taking a
                    // `Vec` leaves an empty one in its place and putting it
                    // back frees nothing, so the swap neither allocates nor
                    // deallocates on the callback.
                    let mut sends = std::mem::take(&mut buses[index].sends);
                    run_sends(
                        &mut sends,
                        SendTap::PreFader,
                        buses,
                        block_start,
                        frames,
                        left,
                        right,
                        &mut send_left[..frames],
                        &mut send_right[..frames],
                        diagnostics,
                    );
                    {
                        let bus = &mut buses[index];
                        apply_gain(&mut bus.gain, block_start, frames, left, right, diagnostics);
                        let muted = bus.muted;
                        bus.mute_gate.run(muted, left, right);
                        apply_pan(&mut bus.pan, block_start, frames, left, right, diagnostics);
                    }
                    run_sends(
                        &mut sends,
                        SendTap::PostFader,
                        buses,
                        block_start,
                        frames,
                        left,
                        right,
                        &mut send_left[..frames],
                        &mut send_right[..frames],
                        diagnostics,
                    );
                    buses[index].sends = sends;

                    // Run on every block this bus renders, for the reason a
                    // track's output line is: mute and solo hand the line
                    // silence or the glide toward it, never nothing, so
                    // nothing above skips the line.
                    if let Some(route) = detector_route.filter(|route| route.source == target) {
                        route.tap(left, right, detector_scratch);
                    }
                    buses[index].output_delay.run(left, right, frames);

                    route_sum(
                        buses[index].output,
                        tracks,
                        buses,
                        frames,
                        left,
                        right,
                        master_left,
                        master_right,
                    );
                }
            }
        }
    }

    /// A block on the entry pass, which is every block of a session that
    /// does not loop.
    #[cfg(test)]
    pub(crate) fn render(
        &mut self,
        block_start: u64,
        frames: usize,
        render_clips: bool,
        devices: &mut impl DeviceChain,
        master_left: &mut [f32],
        master_right: &mut [f32],
    ) {
        self.render_on_pass(
            block_start,
            frames,
            render_clips.then_some(LoopPass::Entry),
            None,
            devices,
            master_left,
            master_right,
        );
    }

    /// Aim the master fader at a new level, which it approaches from wherever
    /// it stands. Nothing here is stamped, so nothing the transport does to the
    /// playhead reaches it.
    pub(crate) fn set_master_fader_target(&mut self, target: f32, smoothing: f32) {
        self.master_fader.set_target(target, smoothing);
    }

    /// Apply the master stage, the last stage of the strip, after the master
    /// insert chain has run: the automation lane's gain, then the fader over
    /// it. The two are separate levels on one signal — the arrangement's master
    /// curve, and where the hand left the fader — so they multiply.
    pub(crate) fn apply_master_gain(
        &mut self,
        block_start: u64,
        frames: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        apply_gain(
            &mut self.master_gain,
            block_start,
            frames,
            &mut left[..frames],
            &mut right[..frames],
            &mut self.diagnostics,
        );
        apply_master_fader(
            &mut self.master_fader,
            frames,
            &mut left[..frames],
            &mut right[..frames],
        );
    }

    /// Hold and publish every track's own strip peak, in the tracks'
    /// registration order, and hand back how many `out` now holds.
    ///
    /// That order carries no meaning of its own: it walks `self.tracks`
    /// rather than `mix_order`, so a caller looks a strip up by its
    /// `track_id` rather than by position.
    ///
    /// Each track accumulated its own callback peak across every chunk
    /// [`Self::render`] rendered this callback (see [`TimelineTrack`]'s
    /// `callback_peak`), exactly as the master's callback peak spans chunks
    /// in `audio_thread.rs`. That accumulator is reset here, once per
    /// callback, so the next callback starts from silence rather than
    /// carrying a stale peak forward.
    pub(crate) fn publish_strip_peaks(
        &mut self,
        frames: u64,
        hold_frames: u64,
        out: &mut [StripPeak; MAX_TIMELINE_TRACKS],
    ) -> usize {
        let mut count = 0;
        for track in self.tracks.iter_mut() {
            let peak = track.meter.hold(track.callback_peak, frames, hold_frames);
            track.callback_peak = 0.0;
            out[count] = StripPeak {
                track_id: track.id,
                peak,
            };
            count += 1;
        }
        count
    }
}

/// Multiply the master fader into one span.
///
/// A settled fader is one number for the whole span, which is the common case:
/// the fader only moves while a hand is on it. A moving one is walked sample by
/// sample and takes no frame, because where it stands is a function of how many
/// samples it has passed rather than of the position those samples play at.
fn apply_master_fader(fader: &mut MasterFader, frames: usize, left: &mut [f32], right: &mut [f32]) {
    if fader.settled() {
        let level = fader.value;
        if level == 1.0 {
            return;
        }
        for index in 0..frames {
            left[index] *= level;
            right[index] *= level;
        }
        return;
    }

    for index in 0..frames {
        let level = fader.next();
        left[index] *= level;
        right[index] *= level;
    }
}

/// The loudest sample either channel of a rendered pair holds.
///
/// Runs inside the audio deadline: one fold over slices the caller already
/// borrowed, no allocation and no branch on data. The same shape as
/// `audio_thread.rs`'s `block_peak`, kept separate because that one folds one
/// interleaved device buffer and this one folds a still-split stereo pair.
fn pair_peak(left: &[f32], right: &[f32]) -> f32 {
    let left_peak = left
        .iter()
        .fold(0.0f32, |peak, sample| peak.max(sample.abs()));
    right
        .iter()
        .fold(left_peak, |peak, sample| peak.max(sample.abs()))
}

/// Lay a track's own clips over what other strips have already summed into its
/// input.
///
/// A route landing on this track's input arrives at that input's compensated
/// depth, while a clip on this track starts at zero, so the clips are held back
/// to meet it. They are staged apart from the input for exactly that reason:
/// what the input carries is aligned already, and running the hold over the
/// pair would delay every contributor a second time — and with them the live
/// input monitored through this track, which is the one signal that must not
/// wait.
///
/// The staging happens on every block, at zero hold and with no clip to render
/// alike, because the line is written on every block this strip renders: a
/// source line skipped while it holds nothing would freeze, and the next hold
/// it is aimed at would replay the passage it froze in.
#[allow(clippy::too_many_arguments)]
fn render_track_source(
    track: &mut TimelineTrack,
    block_start: u64,
    frames: usize,
    clip_pass: Option<LoopPass>,
    window_playback_epoch: u64,
    left: &mut [f32],
    right: &mut [f32],
    source_left: &mut [f32],
    source_right: &mut [f32],
) {
    // Staged over silence, and staged even on a stopped transport: the line
    // has to keep running for the material still inside it to come out, which
    // is what the rest of the strip does with its tails.
    source_left.fill(0.0);
    source_right.fill(0.0);
    if let Some(pass) = clip_pass {
        for clip in &mut track.clips {
            clip.render_on_span(
                block_start,
                frames,
                pass,
                window_playback_epoch,
                source_left,
                source_right,
            );
        }
    }
    track.source_delay.run(source_left, source_right, frames);
    sum_into(left, source_left);
    sum_into(right, source_right);
}

struct ClapAuxScratch<'a> {
    bus_id: usize,
    left: &'a mut [f32],
    right: &'a mut [f32],
}

fn clap_aux_destinations<'a>(
    returns: &'a mut [Option<ActiveClapAuxReturn>; 2],
    buses: &'a mut [Box<TimelineBus>],
    track_id: usize,
    frames: usize,
    mut scratch: Option<ClapAuxScratch<'a>>,
) -> Option<(usize, ClapAuxOutputs<'a>)> {
    let mut pending = returns.each_mut().map(|state| {
        state.as_mut().filter(|state| {
            state.route.source_track_id == track_id && !state.activation_invalidated
        })
    });
    let effect_id = pending.iter().flatten().next()?.route.source_effect_id;
    let mut outputs = [None, None];
    // Each Bus appears once in this traversal, so the output slices cannot alias.
    for bus in buses {
        if let Some(index) = pending.iter().position(|state| {
            state
                .as_ref()
                .is_some_and(|state| state.route.bus_id == bus.id)
        }) {
            if let Some(state) = pending[index].take() {
                let (left, right) = match scratch.take_if(|scratch| scratch.bus_id == bus.id) {
                    Some(scratch) => (scratch.left, scratch.right),
                    None => (
                        &mut bus.input_left[..frames],
                        &mut bus.input_right[..frames],
                    ),
                };
                outputs[index] = Some(ClapAuxOutput {
                    layout: state.route.layout,
                    channels: state.route.channels,
                    mix_enabled: state.latency_supported,
                    activation_invalidated: &mut state.activation_invalidated,
                    left,
                    right,
                });
            }
        }
    }
    Some((effect_id, outputs))
}

/// Run one strip's device chain over the signal in `left` / `right`.
///
/// An effect transforms the signal in place. A generator has no audio input, so
/// it is run over a cleared scratch pair and summed in: the signal reaching the
/// chain at that point survives, and everything after the generator processes
/// the sum. That is the fan-in the app's `rebuildChain` builds — every previous
/// output stays connected and the generator's output joins them — and it is the
/// only way a chain can hold an instrument without the instrument erasing
/// whatever the strip already carried.
///
/// A generator is handed the chain signal too, because a latent instrument
/// delays what passes through it: its events come out as late as it declares,
/// so the strip's own material has to leave the device that late as well. That
/// is what makes the summed declared latency of a chain the arrival its strip
/// really has.
fn run_device_chain(
    chain: &[ChainEntry],
    devices: &mut impl DeviceChain,
    frames: usize,
    GeneratorMix {
        scratch_left,
        scratch_right,
        left,
        right,
    }: GeneratorMix<'_>,
    detector: Option<(DetectorRoute, &[f32])>,
    mut auxiliary: Option<(usize, ClapAuxOutputs<'_>)>,
) {
    for entry in chain {
        match entry.kind {
            DeviceKind::Effect => {
                let detector = detector
                    .filter(|(route, _)| route.effect_id == entry.effect_id)
                    .map(|(route, samples)| DetectorInput {
                        binding: route.port.binding(),
                        samples,
                    });
                devices.run_device(entry.effect_id, left, right, frames, detector);
            }
            DeviceKind::Generator => {
                scratch_left.fill(0.0);
                scratch_right.fill(0.0);
                let auxiliary = if auxiliary
                    .as_ref()
                    .is_some_and(|(effect_id, _)| *effect_id == entry.effect_id)
                {
                    auxiliary
                        .take()
                        .map(|(_, output)| output)
                        .unwrap_or_default()
                } else {
                    [None, None]
                };
                devices.run_generator(
                    entry.effect_id,
                    GeneratorMix {
                        scratch_left: &mut *scratch_left,
                        scratch_right: &mut *scratch_right,
                        left: &mut *left,
                        right: &mut *right,
                    },
                    frames,
                    auxiliary,
                );
                sum_into(left, scratch_left);
                sum_into(right, scratch_right);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn route_sum(
    target: RouteTarget,
    tracks: &mut [Box<TimelineTrack>],
    buses: &mut [Box<TimelineBus>],
    frames: usize,
    left: &[f32],
    right: &[f32],
    master_left: &mut [f32],
    master_right: &mut [f32],
) {
    match target {
        RouteTarget::Track(target_id) => {
            match tracks.iter_mut().find(|track| track.id == target_id) {
                Some(destination) => {
                    sum_into(&mut destination.input_left[..frames], left);
                    sum_into(&mut destination.input_right[..frames], right);
                }
                None => {
                    sum_into(&mut master_left[..frames], left);
                    sum_into(&mut master_right[..frames], right);
                }
            }
        }
        RouteTarget::Bus(target_id) => match buses.iter_mut().find(|bus| bus.id == target_id) {
            Some(destination) => {
                sum_into(&mut destination.input_left[..frames], left);
                sum_into(&mut destination.input_right[..frames], right);
            }
            None => {
                sum_into(&mut master_left[..frames], left);
                sum_into(&mut master_right[..frames], right);
            }
        },
        RouteTarget::Master => {
            sum_into(&mut master_left[..frames], left);
            sum_into(&mut master_right[..frames], right);
        }
    }
}

pub(super) fn sum_into(destination: &mut [f32], source: &[f32]) {
    for (out, sample) in destination.iter_mut().zip(source.iter()) {
        *out += *sample;
    }
}

/// Sum one strip's sends at `tap` into the buses they land on.
///
/// `send_left` / `send_right` are the graph's scratch pair: a send that carries
/// compensation delays its own copy of the tapped signal, which the strip still
/// needs unchanged for everything downstream of the tap.
#[allow(clippy::too_many_arguments)]
fn run_sends(
    sends: &mut [StripSend],
    tap: SendTap,
    buses: &mut [Box<TimelineBus>],
    block_start: u64,
    frames: usize,
    left: &[f32],
    right: &[f32],
    send_left: &mut [f32],
    send_right: &mut [f32],
    diagnostics: &mut TimelineRtDiagnostics,
) {
    for send in sends.iter_mut() {
        if send.tap != tap {
            continue;
        }

        // Ahead of every reason this send might contribute nothing this block:
        // a bus that was removed or never added, and a level that leaves zero,
        // both `continue` below. The line has to see every frame of the tap or
        // its content stops matching the time it is asked for, and the send
        // would then read audio from whenever it last ran.
        //
        // The copy into the scratch pair is unconditional, because the line
        // runs in place and the strip still needs the tapped block unchanged
        // for everything downstream of the tap. Copying only while the send
        // holds would put a second branch on the hold here, beside the one
        // `run` already owns; one block copy per send is what keeps that
        // decision in a single place.
        send_left.copy_from_slice(&left[..frames]);
        send_right.copy_from_slice(&right[..frames]);
        send.delay.run(send_left, send_right, frames);
        let (left, right) = (&send_left[..frames], &send_right[..frames]);

        let Some(bus) = buses.iter_mut().find(|bus| bus.id == send.bus_id) else {
            // A send is the one command whose target is resolved at render
            // time, so a bus that was removed or never added can only be
            // reported from here. Latching it counts the send going dead once
            // instead of once every callback for as long as it stays dead.
            if !send.bus_missing {
                send.bus_missing = true;
                diagnostics.record_unresolved_send_bus();
            }
            continue;
        };
        send.bus_missing = false;

        if let Some(level) = send.level.block_constant(block_start, frames) {
            if level == 0.0 {
                continue;
            }
            for index in 0..frames {
                bus.input_left[index] += left[index] * level;
                bus.input_right[index] += right[index] * level;
            }
            continue;
        }

        for index in 0..frames {
            let level = send.level.value_at(block_start + index as u64, diagnostics);
            bus.input_left[index] += left[index] * level;
            bus.input_right[index] += right[index] * level;
        }
    }
}

fn apply_gain(
    gain: &mut RampedParam,
    block_start: u64,
    frames: usize,
    left: &mut [f32],
    right: &mut [f32],
    diagnostics: &mut TimelineRtDiagnostics,
) {
    if let Some(value) = gain.block_constant(block_start, frames) {
        if value == 1.0 {
            return;
        }
        for index in 0..frames {
            left[index] *= value;
            right[index] *= value;
        }
        return;
    }

    for index in 0..frames {
        let value = gain.value_at(block_start + index as u64, diagnostics);
        left[index] *= value;
        right[index] *= value;
    }
}

fn apply_pan(
    pan: &mut RampedParam,
    block_start: u64,
    frames: usize,
    left: &mut [f32],
    right: &mut [f32],
    diagnostics: &mut TimelineRtDiagnostics,
) {
    if let Some(value) = pan.block_constant(block_start, frames) {
        if value == 0.0 {
            return;
        }
        let gains = stereo_pan_gains(value);
        for index in 0..frames {
            let (out_left, out_right) = pan_frame(gains, left[index], right[index]);
            left[index] = out_left;
            right[index] = out_right;
        }
        return;
    }

    for index in 0..frames {
        let value = pan.value_at(block_start + index as u64, diagnostics);
        let gains = stereo_pan_gains(value);
        let (out_left, out_right) = pan_frame(gains, left[index], right[index]);
        left[index] = out_left;
        right[index] = out_right;
    }
}

/// The stereo panning rule of Web Audio's `StereoPannerNode` for a stereo
/// input, which is the law the app's own strip already pans by: one side is
/// folded into the other along a quarter-sine curve, so a hard pan keeps the
/// far channel's material rather than discarding it.
///
/// A centred pan is an exact identity. The general formula would multiply the
/// opposite channel by `cos(pi/2)`, which is not exactly zero in `f32`, and a
/// default pan must not colour a mix at all.
#[inline]
pub(super) fn stereo_pan_gains(pan: f32) -> (f32, f32, f32, f32) {
    let pan = pan.clamp(-1.0, 1.0);
    if pan == 0.0 {
        return (1.0, 0.0, 0.0, 1.0);
    }

    if pan < 0.0 {
        let angle = (pan + 1.0) * std::f32::consts::FRAC_PI_2;
        (1.0, angle.cos(), 0.0, angle.sin())
    } else {
        let angle = pan * std::f32::consts::FRAC_PI_2;
        (angle.cos(), 0.0, angle.sin(), 1.0)
    }
}

#[inline]
pub(super) fn pan_frame(gains: (f32, f32, f32, f32), left: f32, right: f32) -> (f32, f32) {
    let (left_from_left, left_from_right, right_from_left, right_from_right) = gains;
    (
        left * left_from_left + right * left_from_right,
        left * right_from_left + right * right_from_right,
    )
}
