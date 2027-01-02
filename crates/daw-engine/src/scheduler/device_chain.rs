//! The timeline-facing device chain adapter over the scheduler effect table.

use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::plugin_slot::ClapAuxOutputs;
use crate::plugin_slot::DetectorInput;
use crate::plugin_slot::TransportState;
use crate::scheduler::devices::processing::DeviceAudioSpan;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::effects::processing::feed_dry_delay;
use crate::scheduler::effects::processing::process_device;
use crate::scheduler::effects::processing::run_dry_delay;
use crate::scheduler::effects::table::IdSlotIndex;
use crate::timeline::DeviceChain;
use crate::timeline::GeneratorMix;

/// Runs one track's device chain over that track's signal.
///
/// The effects stay in the scheduler's id-indexed table alongside their MIDI
/// state, so the graph borrows them for the length of one render rather than
/// owning them — and resolves each chain entry by id in O(1), because this
/// runs once per device per callback and a table scan per entry was the cost
/// the derived capacity made deadline-fatal.
pub(in crate::scheduler) struct TrackDeviceChain<'a> {
    pub(in crate::scheduler) effects: &'a mut Vec<ActiveEffect>,
    pub(in crate::scheduler) effect_index: &'a IdSlotIndex,
    pub(in crate::scheduler) midi_rt_diagnostics: &'a mut ActiveMidiRtDiagnostics,
    pub(in crate::scheduler) transport: TransportState,
    pub(in crate::scheduler) sample_rate: f32,
    pub(in crate::scheduler) device_resting_enabled: bool,
}
/// Resolve one chain entry to the device it names.
///
/// The lookup is taken ahead of every early-out, because a device a chain
/// skips still owns a dry line the next bypass will read. It borrows the table
/// rather than `self` so a caller can hold the diagnostics field at the same
/// time.
#[inline]
pub(in crate::scheduler) fn resolve_effect<'a>(
    effects: &'a mut [ActiveEffect],
    effect_index: &IdSlotIndex,
    effect_id: usize,
) -> Option<&'a mut ActiveEffect> {
    let slot = effect_index.lookup(effect_id)?;
    effects.get_mut(slot)
}
impl DeviceChain for TrackDeviceChain<'_> {
    fn run_device(
        &mut self,
        effect_id: usize,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
        detector: Option<DetectorInput<'_>>,
    ) {
        let Some(effect) = resolve_effect(self.effects, self.effect_index, effect_id) else {
            return;
        };

        if effect.bypassed {
            // Same contract as the master chain: a bypassed device passes its
            // signal through its own latency and discards MIDI queued while
            // bypassed rather than banking it into a burst of stale note-ons.
            //
            // A body the callback's discard pass runs is the exception, on the
            // same terms it is everywhere else: the block reaches it, so its
            // queue is read there rather than dropped here.
            run_dry_delay(effect, left, right, frames);
            if !effect.runs_discarded() {
                effect.discard_pending_midi();
            }
            return;
        }

        // The running pass keeps the line current with the signal the effect
        // was handed, so the next bypass reads back audio rather than the
        // block the device was last bypassed on. One pass per block either
        // way: the bypassed branch above read and wrote the same ring.
        feed_dry_delay(effect, left, right, frames);
        process_device(
            effect,
            &self.transport,
            self.sample_rate,
            self.midi_rt_diagnostics,
            self.device_resting_enabled,
            DeviceAudioSpan {
                left,
                right,
                frames,
                detector,
                auxiliary: [None, None],
            },
        );
    }

    fn run_generator(
        &mut self,
        effect_id: usize,
        GeneratorMix {
            scratch_left,
            scratch_right,
            left,
            right,
        }: GeneratorMix<'_>,
        frames: usize,
        auxiliary: ClapAuxOutputs<'_>,
    ) {
        let Some(effect) = resolve_effect(self.effects, self.effect_index, effect_id) else {
            return;
        };

        // An instrument declaring latency emits its events that many frames
        // after it was asked for them, so everything else on the strip leaves
        // the device that late too — otherwise the strip's clips would sound
        // ahead of the arrival the chain declares, and ahead of every sibling
        // held to meet it. The dry line is aimed at the declared figure and
        // takes its one pass for the block here, over the chain signal and
        // never over the scratch: bypassed or not, because a bypassed device
        // keeps its latency.
        run_dry_delay(effect, left, right, frames);

        if effect.bypassed {
            // The scratch stays as the chain cleared it, so the instrument
            // contributes silence. MIDI queued while bypassed is discarded
            // rather than banked into a burst of stale note-ons — except for a
            // body the callback's discard pass runs, whose queue that pass
            // reads on the block it is handed.
            if !effect.runs_discarded() {
                effect.discard_pending_midi();
            }
        } else {
            process_device(
                effect,
                &self.transport,
                self.sample_rate,
                self.midi_rt_diagnostics,
                self.device_resting_enabled,
                DeviceAudioSpan {
                    left: scratch_left,
                    right: scratch_right,
                    frames,
                    detector: None,
                    auxiliary,
                },
            );
        }

        // Last, over whatever the pass above left in the scratch: a
        // generator's material starts at zero on a strip whose input has
        // already waited, so it is held back to meet what landed there before
        // it joins the chain signal.
        //
        // Whichever pass ran, bypass included: the chain clears the pair it
        // hands an instrument, so a bypassed generator feeds its line silence
        // and the tail it was holding drains out on schedule. Skipped over the
        // bypassed blocks, the line would stand still and hand back the
        // material from before the switch when the device came back.
        if let Some(hold) = effect.input_hold.as_mut() {
            hold.run(scratch_left, scratch_right, frames);
        }
    }
}
