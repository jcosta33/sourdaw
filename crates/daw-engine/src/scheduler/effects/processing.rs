//! Per-effect processing glue: dry lines, MIDI FX/probability reconciliation,
//! and the call into the device owner's audio dispatch.
//!
//! The per-device match over the processing core lives under `devices`; this
//! module only settles the per-effect MIDI state before handing the block on
//! and clears the queue once the device reports it consumed the events.

use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::midi_fx::MidiFx;
use crate::plugin_slot::ClapAuxOutputs;
use crate::plugin_slot::DetectorInput;
use crate::plugin_slot::PluginAudioPorts;
use crate::plugin_slot::TransportState;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::ActiveEffect;

/// Run a device's dry delay over the signal passing through its place.
///
/// `run_device` takes this pass only while its effect is bypassed, in place
/// of processing. `run_generator` takes it every block regardless of bypass,
/// over the chain signal the instrument never sees, because a latent
/// instrument delays what passes through it exactly as a latent effect does.
/// Either way a device keeps its latency, the convention Cubase and Reaper
/// both follow, so switching a latent plugin in and out never shifts the
/// strip against the rest of the mix or clicks at the switch. A device
/// declaring no latency owns no line and passes through untouched, as it
/// always did.
#[inline]
pub(in crate::scheduler) fn run_dry_delay(
    effect: &mut ActiveEffect,
    left: &mut [f32],
    right: &mut [f32],
    frames: usize,
) {
    if matches!(effect.instance, PluginCore::TransientShaper(_)) {
        for sample in left
            .iter_mut()
            .take(frames)
            .chain(right.iter_mut().take(frames))
        {
            if !sample.is_finite() {
                *sample = 0.0;
            }
        }
    }
    if let Some(delay) = effect.dry_delay.as_mut() {
        delay.process(left, right, frames);
    }
}

/// Keep a running device's dry line holding the signal that device is handed.
///
/// The line is what the next bypass reads back, so it has to be current on
/// every block the chain visits the device. Left standing while the device
/// runs, it would hand back the audio that was passing through it when the
/// device was last bypassed — the whole of the first `latency` frames after
/// the switch — and a line cleared at the switch instead would hand back a
/// hole of silence. Fed, the switch moves nothing at all.
///
/// Exactly one of this and [`run_dry_delay`] runs per device per block: the
/// bypassed pass reads the line and writes it in the same walk, so a feed
/// beside it would advance the ring twice and halve the delay.
#[inline]
pub(in crate::scheduler) fn feed_dry_delay(
    effect: &mut ActiveEffect,
    left: &[f32],
    right: &[f32],
    frames: usize,
) {
    if let Some(delay) = effect.dry_delay.as_mut() {
        delay.feed(left, right, frames);
    }
}

/// The audio pair and plugin ports one device pass is handed.
pub(in crate::scheduler) struct DeviceAudioSpan<'a> {
    pub(in crate::scheduler) left: &'a mut [f32],
    pub(in crate::scheduler) right: &'a mut [f32],
    pub(in crate::scheduler) frames: usize,
    pub(in crate::scheduler) detector: Option<DetectorInput<'a>>,
    pub(in crate::scheduler) auxiliary: ClapAuxOutputs<'a>,
}

/// Run a device's own pass: the MIDI it is holding, then its audio.
///
/// The dry line is not touched here. What a device's line holds is decided by
/// the kind of device it is — an effect's line follows the signal it was
/// handed, a generator's holds the chain signal the generator never sees — so
/// each caller takes that line's one pass for the block itself.
#[inline]
pub(in crate::scheduler) fn process_device(
    effect: &mut ActiveEffect,
    transport: &TransportState,
    sample_rate: f32,
    midi_rt_diagnostics: &mut ActiveMidiRtDiagnostics,
    DeviceAudioSpan {
        left,
        right,
        frames,
        detector,
        auxiliary,
    }: DeviceAudioSpan<'_>,
) {
    effect.probability_evaluator.process_midi_with_diagnostics(
        &mut effect.pending_midi,
        transport,
        sample_rate,
        frames,
        midi_rt_diagnostics,
    );
    for fx in effect.midi_fx.iter_mut() {
        fx.process_midi_with_diagnostics(
            &mut effect.pending_midi,
            transport,
            sample_rate,
            frames,
            midi_rt_diagnostics,
        );
    }
    effect
        .stored_pedals
        .confirm_queued_live(effect.pending_midi.as_slice());
    effect
        .live_controllers
        .confirm_queued_live(effect.pending_midi.as_slice());
    effect.spared_midi_prefix = 0;

    let consumed = effect.instance.process_block(
        left,
        right,
        frames,
        effect.pending_midi.as_slice(),
        transport,
        midi_rt_diagnostics,
        PluginAudioPorts {
            detector,
            auxiliary,
        },
    );
    if consumed {
        effect.pending_midi.clear();
    }
}
