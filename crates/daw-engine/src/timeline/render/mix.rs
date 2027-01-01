use super::super::automation::RampedParam;
use super::super::clips::LoopPass;
use super::super::compensation::ActiveClapAuxReturn;
use super::super::diagnostics::TimelineRtDiagnostics;
use super::super::graph::{ChainEntry, DetectorRoute, DeviceKind, RouteTarget, SendTap};
use super::super::pan_law::{pan_law_compensation_gain, PanLawBlock};
use super::super::strips::{StripSend, TimelineBus, TimelineTrack, TimelineVca};
use super::super::MasterFader;
use super::{DeviceChain, GeneratorMix};
use crate::plugin_slot::{ClapAuxOutput, ClapAuxOutputs, DetectorInput};

/// Multiply the master fader into one span.
///
/// A settled fader is one number for the whole span, which is the common case:
/// the fader only moves while a hand is on it. A moving one is walked sample by
/// sample and takes no frame, because where it stands is a function of how many
/// samples it has passed rather than of the position those samples play at.
pub(super) fn apply_master_fader(
    fader: &mut MasterFader,
    frames: usize,
    left: &mut [f32],
    right: &mut [f32],
) {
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
/// borrowed, no allocation and no branch on data. The same shape as the
/// callback's interleaved-buffer peak, kept separate because that one folds a
/// device buffer and this one folds a still-split stereo pair.
pub(super) fn pair_peak(left: &[f32], right: &[f32]) -> f32 {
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
pub(super) fn render_track_source(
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
        track.clips.for_each_mut(|clip| {
            clip.render_on_span(
                block_start,
                frames,
                pass,
                window_playback_epoch,
                source_left,
                source_right,
            );
        });
    }
    track.source_delay.run(source_left, source_right, frames);
    sum_into(left, source_left);
    sum_into(right, source_right);
}

pub(super) struct ClapAuxScratch<'a> {
    pub(super) bus_id: usize,
    pub(super) left: &'a mut [f32],
    pub(super) right: &'a mut [f32],
}

pub(super) fn clap_aux_destinations<'a>(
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
pub(super) fn run_device_chain(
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
pub(super) fn route_sum(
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

pub(in crate::timeline) fn sum_into(destination: &mut [f32], source: &[f32]) {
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
pub(super) fn run_sends(
    sends: &mut [StripSend],
    tap: SendTap,
    buses: &mut [Box<TimelineBus>],
    block_start: u64,
    frames: usize,
    left: &[f32],
    right: &[f32],
    send_left: &mut [f32],
    send_right: &mut [f32],
    hold_closed_gates: bool,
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
        let effective_send_gated =
            send.solo_gated || (hold_closed_gates && send.solo_gate.level == 0.0);
        send.solo_gate.run(
            effective_send_gated,
            &mut send_left[..frames],
            &mut send_right[..frames],
        );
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

pub(super) fn apply_gain(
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

pub(super) fn apply_pan(
    pan: &mut RampedParam,
    pan_law: PanLawBlock<'_>,
    block_start: u64,
    frames: usize,
    left: &mut [f32],
    right: &mut [f32],
    diagnostics: &mut TimelineRtDiagnostics,
) {
    let block_pan = pan.block_constant(block_start, frames);
    if let (Some(value), PanLawBlock::Constant(delta_db)) = (block_pan, pan_law) {
        if value == 0.0 && delta_db == 0.0 {
            return;
        }
        let gains = stereo_pan_gains_with_law(value, delta_db);
        for index in 0..frames {
            let (out_left, out_right) = super::pan_frame(gains, left[index], right[index]);
            left[index] = out_left;
            right[index] = out_right;
        }
        return;
    }

    for index in 0..frames {
        let value = match block_pan {
            Some(value) => value,
            None => pan.value_at(block_start + index as u64, diagnostics),
        };
        let gains = stereo_pan_gains_with_law(value, pan_law.delta_at(index));
        let (out_left, out_right) = super::pan_frame(gains, left[index], right[index]);
        left[index] = out_left;
        right[index] = out_right;
    }
}

/// Stereo panning gains adjusted by the project pan law's `center_delta_db`.
///
/// When `scale == 1.0` (including the `-3 dB` baseline or hard-panned `|pan| >= 1`),
/// returns `stereo_pan_gains(pan)` unchanged so `-3 dB` stays bit-identical.
#[inline]
pub(in crate::timeline) fn stereo_pan_gains_with_law(
    pan: f32,
    center_delta_db: f32,
) -> (f32, f32, f32, f32) {
    let (l_l, l_r, r_l, r_r) = stereo_pan_gains(pan);
    let scale = pan_law_compensation_gain(pan, center_delta_db);
    if scale == 1.0 {
        return (l_l, l_r, r_l, r_r);
    }
    (l_l * scale, l_r * scale, r_l * scale, r_r * scale)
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
pub(in crate::timeline) fn stereo_pan_gains(pan: f32) -> (f32, f32, f32, f32) {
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
pub(in crate::timeline) fn pan_frame(
    gains: (f32, f32, f32, f32),
    left: f32,
    right: f32,
) -> (f32, f32) {
    let (left_from_left, left_from_right, right_from_left, right_from_right) = gains;
    (
        left * left_from_left + right * left_from_right,
        left * right_from_left + right * right_from_right,
    )
}

pub(super) fn vca_render_state(
    vca_id: Option<usize>,
    vcas: &[TimelineVca],
) -> Option<(&RampedParam, bool)> {
    let id = vca_id?;
    let vca = vcas.iter().find(|vca| vca.id == id)?;
    Some((&vca.gain, vca.muted))
}

pub(super) fn apply_vca_gain(
    gain: &RampedParam,
    block_start: u64,
    frames: usize,
    left: &mut [f32],
    right: &mut [f32],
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

    let mut ramping = *gain;
    let mut scratch_diagnostics = TimelineRtDiagnostics::new();
    for index in 0..frames {
        let value = ramping.value_at(block_start + index as u64, &mut scratch_diagnostics);
        left[index] *= value;
        right[index] *= value;
    }
}
