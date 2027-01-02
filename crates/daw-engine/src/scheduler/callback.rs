//! The audio callback entry point and its block rendering order.

use crate::audio_thread::MAX_CALLBACK_FRAMES;
use crate::scheduler::devices::processing::DeviceAudioSpan;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::effects::processing::feed_dry_delay;
use crate::scheduler::effects::processing::process_device;
use crate::scheduler::effects::processing::run_dry_delay;
use crate::scheduler::engine::AudioScheduler;
use crate::timeline::MonitorInput;

impl AudioScheduler {
    /// Process a block of audio (called by the device's render callback,
    /// `RenderFn` in `crate::device`).
    ///
    /// The order is the strip's: the timeline renders tracks, sends, buses and
    /// the master sum; the master insert chain runs over that sum; the master
    /// fader is applied last. The playhead advances by exactly the frames
    /// rendered, and only while the transport is playing, which is what makes
    /// a clip start and a parameter stamp address a position rather than a
    /// callback.
    ///
    /// A loop seam inside the callback splits the timeline stages — the ones
    /// addressed in timeline frames — at the frame the region ends on, so the
    /// seam lands on its sample rather than on the next block boundary. The
    /// master insert chain is not split: it is a fixed device chain over the
    /// summed mix, addressed by nothing on the timeline, and it already runs
    /// unchanged across a stopped transport.
    #[inline]
    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        self.process_block_with_monitor(left, right, num_samples, None);
    }

    pub(crate) fn process_block_with_monitor(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        num_samples: usize,
        monitor: Option<MonitorInput<'_>>,
    ) {
        // The caller's ask is a request; the pair it handed is the truth. Every
        // stage below indexes that pair by the count it is given, so the
        // clamped figure is what all of them are handed — an unclamped ask
        // would slice past the buffers.
        let frames = num_samples
            .min(left.len())
            .min(right.len())
            .min(MAX_CALLBACK_FRAMES);

        let (spans, span_count) = self.render_timeline_spans(frames, left, right, monitor);

        // The master list carries insertion order explicitly. It is independent
        // of the effect table's swap-remove slots, so a teardown cannot change
        // the order in which surviving master inserts process.
        #[cfg(test)]
        let mut master_visits = 0;
        let mut master = self.master_work.head;
        while master != 0 {
            let slot = master as usize - 1;
            master = self.master_work.links[slot].next;
            #[cfg(test)]
            {
                master_visits += 1;
            }
            let effect = &mut self.effects[slot];
            // Only an effect no track claims belongs on the master insert
            // chain. One on a track chain already ran over that track's signal
            // in `render_timeline`, which owns feeding its dry line and
            // clearing its MIDI exactly as this loop does — so it is decided
            // ahead of the dry line, which would otherwise be fed twice on one
            // block and run at half speed.
            if effect.placement != EffectPlacement::MasterChain {
                continue;
            }

            if effect.bypassed {
                run_dry_delay(effect, left, right, frames);
                // Unless the discard pass below is going to hand it this very
                // block, in which case its queue is that pass's to drain.
                if !effect.runs_discarded() {
                    effect.discard_pending_midi();
                }
                continue;
            }

            feed_dry_delay(effect, left, right, frames);

            process_device(
                effect,
                &self.transport,
                self.sample_rate,
                &mut self.midi_rt_diagnostics,
                self.device_resting_enabled,
                DeviceAudioSpan {
                    left,
                    right,
                    frames,
                    detector: None,
                    auxiliary: [None, None],
                },
            );
        }

        // Then every body that has to render although no chain will run it,
        // into scratch this callback throws away. Its command surface is
        // drained by its process call and by nothing else
        // ([`NativePlugin::runs_while_detached`]), so a callback that skipped it
        // would bank the notes, parameters and loads its control side pushed
        // until its ring was full and hand the whole stale backlog to the first
        // chain that took the device. Detached or bypassed on a chain makes no
        // difference to that: both leave the device's pass unrun, and a
        // musician bypassing a sampler mid-roll is the commoner of the two.
        //
        // It runs after the chains and the master list, and ahead of the
        // detached-MIDI cleanup below, because `process_device` is what drains
        // `pending_midi`: cleared first, this block's events would be discarded
        // before the body read them, with the sounding bits that record them
        // already spent. The bypass branches on both chain paths and on the
        // master list leave this population's queue alone for the same reason.
        //
        // No dry line is fed or read. A bypassed device's line takes its one
        // pass for the block in the chain that holds it, and a detached one's
        // is decided by the placement that takes it next — every splice ships a
        // fresh silent line. This pass renders nothing any chain will hear.
        let mut discard_index = 0;
        while discard_index < self.discard_run_work.slots.len() {
            let slot = self.discard_run_work.slots[discard_index];
            discard_index += 1;
            debug_assert!(
                slot < self.effects.len(),
                "discard run work points beyond the effect table"
            );
            let discard_left = &mut self.discard_scratch_left[..frames];
            let discard_right = &mut self.discard_scratch_right[..frames];
            // Zeroed per body, on the same law the timeline's generators run
            // under: a body that sums into the pair it is handed would
            // otherwise render over the previous body's discarded block.
            discard_left.fill(0.0);
            discard_right.fill(0.0);
            process_device(
                &mut self.effects[slot],
                &self.transport,
                self.sample_rate,
                &mut self.midi_rt_diagnostics,
                self.device_resting_enabled,
                DeviceAudioSpan {
                    left: discard_left,
                    right: discard_right,
                    frames,
                    detector: None,
                    auxiliary: [None, None],
                },
            );
        }

        // The master list intentionally contains only master members. Detached
        // effects still need their MIDI discarded, but following the compact
        // pending set keeps that cleanup proportional to queued events rather
        // than the table's capacity.
        self.remove_empty_pending_midi_work();
        let mut pending_index = 0;
        while pending_index < self.pending_midi_work.slots.len() {
            let slot = self.pending_midi_work.slots[pending_index];
            #[cfg(test)]
            {
                self.rt_work.pending_midi_work_visits += 1;
            }
            let effect = &mut self.effects[slot];
            if effect.runs_nowhere() {
                effect.discard_pending_midi();
                self.pending_midi_work.remove(slot);
            } else {
                pending_index += 1;
            }
        }
        #[cfg(test)]
        {
            self.rt_work.master_table_visits += master_visits;
        }

        // The master fader is the last stage of the strip and is stamped in
        // timeline frames, so it follows the split the timeline stages made:
        // applied once over the whole callback, a ramp would glide through the
        // seam as if the loop had never closed.
        for span in &spans[..span_count] {
            self.timeline.apply_master_gain(
                span.block_start,
                span.frames,
                &mut left[span.offset..span.offset + span.frames],
                &mut right[span.offset..span.offset + span.frames],
            );
        }
    }
}
