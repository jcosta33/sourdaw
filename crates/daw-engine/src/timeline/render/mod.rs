use self::mix::{
    apply_gain, apply_master_fader, apply_pan, apply_vca_gain, clap_aux_destinations, pair_peak,
    render_track_source, route_sum, run_device_chain, run_sends, vca_render_state, ClapAuxScratch,
};
use super::clips::LoopPass;
use super::graph::{
    any_solo_active, strip_is_solo_gated, MixNode, RouteTarget, SendTap, TimelineGraph,
    MAX_TIMELINE_TRACKS,
};
use super::pan_law::{PanLaw, PanLawBlock};
use super::strips::MonitorInput;
use crate::plugin_slot::{ClapAuxOutputs, DetectorInput};
use crate::scheduler::StripPeak;

mod mix;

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
                track.clips.for_each_mut(|clip| {
                    clip.prime_windows(block_start, frames, pass, self.window_playback_epoch);
                });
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
                track.clips.for_each_mut(|clip| {
                    clip.idle_windows(self.window_playback_epoch);
                });
            }
        }
        let Self {
            tracks,
            buses,
            vcas,
            mix_order,
            detector_route,
            clap_aux_returns,
            clap_aux_compensation,
            detector_scratch,
            pan_law,
            pan_law_delta_scratch,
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

        let pan_law_block = if pan_law.settled() {
            PanLawBlock::Constant(pan_law.value)
        } else {
            let deltas = &mut pan_law_delta_scratch[..frames];
            for delta in deltas.iter_mut() {
                *delta = pan_law.next();
            }
            PanLawBlock::Ramped(deltas)
        };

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

        let any_solo = any_solo_active(tracks, buses, vcas);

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

                    let solo_engaged = strip_is_solo_gated(
                        tracks[index].solo_safe,
                        tracks[index].solo_gated,
                        tracks[index].solo_gate_authoritative,
                        tracks[index].soloed,
                        tracks[index].vca_id,
                        tracks[index].output,
                        any_solo,
                        tracks,
                        buses,
                        vcas,
                    );
                    let vca_state = vca_render_state(tracks[index].vca_id, vcas);
                    {
                        let track = &mut tracks[index];
                        // Solo-in-place, ahead of both send taps. Placed with the mute
                        // instead, every track the engineer is not listening to would
                        // go on feeding its pre-fader send into the return buses. See
                        // `TimelineTrack`. The gate declicks rather than stepping:
                        // the send sees the glide, exactly as the web engine's
                        // `preFaderTap` does.
                        let solo_was_open = track.solo_gate.level > 0.0;
                        track.solo_gate.run(solo_engaged, left, right);
                        let hold_closed_gates =
                            solo_engaged && (solo_was_open || track.solo_gate.level > 0.0);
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
                            hold_closed_gates,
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
                        if let Some((vca_gain, _)) = vca_state {
                            apply_vca_gain(vca_gain, block_start, frames, left, right);
                        }
                        let effective_muted =
                            track.muted || vca_state.is_some_and(|(_, vca_muted)| vca_muted);
                        track.mute_gate.run(effective_muted, left, right);
                        let track_pan_law = if track.pan_law_bypassed {
                            PanLawBlock::Constant(0.0)
                        } else {
                            pan_law_block
                        };
                        apply_pan(
                            &mut track.pan,
                            track_pan_law,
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
                            hold_closed_gates,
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
                        // Meter the strip before its output route delay so the
                        // track meter matches the Web Audio tap point while the
                        // master meter continues reading after all route delays.
                        // Folded into this callback's running peak rather than
                        // replacing it, because a callback can render this track
                        // over several chunks.
                        track.callback_peak = track.callback_peak.max(pair_peak(left, right));
                        let effective_direct_output_muted = track.direct_output_muted
                            || (hold_closed_gates && track.direct_output_gate.level == 0.0);
                        track
                            .direct_output_gate
                            .run(effective_direct_output_muted, left, right);
                        track.output_delay.run(left, right, frames);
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
                    let solo_engaged = strip_is_solo_gated(
                        buses[index].solo_safe,
                        buses[index].solo_gated,
                        buses[index].solo_gate_authoritative,
                        buses[index].soloed,
                        buses[index].vca_id,
                        buses[index].output,
                        any_solo,
                        tracks,
                        buses,
                        vcas,
                    );
                    let vca_state = vca_render_state(buses[index].vca_id, vcas);
                    let solo_was_open = buses[index].solo_gate.level > 0.0;
                    buses[index].solo_gate.run(solo_engaged, left, right);
                    let hold_closed_gates =
                        solo_engaged && (solo_was_open || buses[index].solo_gate.level > 0.0);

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
                        hold_closed_gates,
                        diagnostics,
                    );
                    {
                        let bus = &mut buses[index];
                        apply_gain(&mut bus.gain, block_start, frames, left, right, diagnostics);
                        if let Some((vca_gain, _)) = vca_state {
                            apply_vca_gain(vca_gain, block_start, frames, left, right);
                        }
                        let effective_muted =
                            bus.muted || vca_state.is_some_and(|(_, vca_muted)| vca_muted);
                        bus.mute_gate.run(effective_muted, left, right);
                        apply_pan(
                            &mut bus.pan,
                            pan_law_block,
                            block_start,
                            frames,
                            left,
                            right,
                            diagnostics,
                        );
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
                        hold_closed_gates,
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
                    {
                        let bus = &mut buses[index];
                        let effective_direct_output_muted = bus.direct_output_muted
                            || (hold_closed_gates && bus.direct_output_gate.level == 0.0);
                        bus.direct_output_gate
                            .run(effective_direct_output_muted, left, right);
                        bus.output_delay.run(left, right, frames);
                    }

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

        if frames > 0 {
            for vca in vcas.iter_mut() {
                if vca.gain.block_constant(block_start, frames).is_none() {
                    for index in 0..frames {
                        let _ = vca.gain.value_at(block_start + index as u64, diagnostics);
                    }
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

    /// Set the project-wide pan law, snapping immediately (`None`) or gliding
    /// smoothly (`Some(time_constant_seconds)`).
    pub(crate) fn set_pan_law(
        &mut self,
        pan_law: PanLaw,
        smoothing_seconds: Option<f32>,
        sample_rate: f32,
    ) {
        self.pan_law
            .set_target(pan_law.center_delta_db(), smoothing_seconds, sample_rate);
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

#[cfg(test)]
pub(in crate::timeline) use mix::stereo_pan_gains_with_law;
#[cfg(test)]
pub(super) use mix::stereo_pan_gains;
pub(super) use mix::{pan_frame, sum_into};
