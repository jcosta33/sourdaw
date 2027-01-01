//! Clip, playhead, automation and master-fader handlers over the timeline graph.

use crate::hosted_touch::{TouchOperation, TouchPlacement, TouchReceipt, TouchRequest};
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::engine::AudioScheduler;
use crate::timeline::AutomationTarget;
use crate::timeline::AutomationWrite;
use crate::timeline::ClipPlacement;
use crate::timeline::ClipPlayback;
use crate::timeline::DeviceParamEvent;
use crate::timeline::DeviceParamTarget;
use crate::timeline::LoopPass;
use crate::timeline::PanLaw;
use crate::timeline::RetiredTimelineObject;
use crate::timeline::TimelineClip;
use std::sync::Arc;

impl AudioScheduler {
    /// Add a clip, with its decoded material, to a track.
    pub(in crate::scheduler) fn handle_add_clip(
        &mut self,
        track_id: usize,
        clip: Box<TimelineClip>,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.add_clip(track_id, clip).map(|rejected| {
            RetiredGraphObjects::timeline(RetiredTimelineObject::Clip { _clip: rejected })
        })
    }

    pub(in crate::scheduler) fn handle_remove_clip(
        &mut self,
        track_id: usize,
        clip_id: usize,
    ) -> Option<RetiredGraphObjects> {
        self.timeline
            .remove_clip(track_id, clip_id)
            .map(|clip| RetiredGraphObjects::timeline(RetiredTimelineObject::Clip { _clip: clip }))
    }

    /// Move or trim a clip. Non-destructive: only the window onto the source
    /// material moves, so restoring the placement restores the edit.
    pub(in crate::scheduler) fn handle_set_clip_placement(
        &mut self,
        track_id: usize,
        clip_id: usize,
        placement: ClipPlacement,
    ) -> Option<RetiredGraphObjects> {
        self.timeline
            .set_clip_placement(track_id, clip_id, placement);
        None
    }

    /// Re-state a clip's level, its fades and its rate. Non-destructive in the
    /// same way `SetClipPlacement` is.
    pub(in crate::scheduler) fn handle_set_clip_playback(
        &mut self,
        track_id: usize,
        clip_id: usize,
        playback: ClipPlayback,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_clip_playback(track_id, clip_id, playback);
        None
    }

    /// Place the playhead at an absolute timeline frame. The playhead advances
    /// by the block size while the transport is playing and stands still while
    /// it is not, so clips and stamped parameter changes are addressed in
    /// frames rather than in callbacks.
    ///
    /// A locate also drops the automation the locate made stale; see
    /// [`crate::timeline::TimelineGraph::seek`] for what the control thread
    /// then owns.
    pub(in crate::scheduler) fn handle_seek_frames(
        &mut self,
        frame: u64,
    ) -> Option<RetiredGraphObjects> {
        self.hosted_touches.clear();
        // The locate takes the playhead off the frames a sounding
        // note's note-off was written for. Nothing will render
        // them, so the note is released at the head of what plays
        // from the new position, and a live key with it: the
        // player's own frames are behind the playhead too. A
        // stopped transport sounded nothing to release.
        if self.transport.is_playing {
            // Same law as the stop above, and the same record-now,
            // pay-at-the-end-of-the-drain route: a command later
            // in this drain can still take the device away before
            // its block.
            self.owe_all_releases();
        }
        self.drop_banked_chases();
        self.timeline.advance_window_playback_epoch();
        self.timeline.seek(frame);
        self.playhead_frames = frame;
        self.loop_pass = LoopPass::Entry;
        None
    }

    /// A change to a mixer parameter, and how it joins whatever that parameter
    /// already has queued. Every stamp is an absolute timeline frame, so a
    /// change lands on the frame it names whichever block carries the command.
    pub(in crate::scheduler) fn handle_automate_param(
        &mut self,
        target: AutomationTarget,
        write: AutomationWrite,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.automate(target, write);
        None
    }

    /// Aim the master fader at `value`, approaching it by `smoothing` of the
    /// distance left per sample.
    ///
    /// A fader gesture carries no timeline coordinate, which is why this is a
    /// command of its own rather than an [`GraphCommand::AutomateParam`] on
    /// [`AutomationTarget::MasterGain`]. That lane holds what the arrangement
    /// does to the master at a named frame, and every write in it answers to
    /// seek, hold and the loop wrap; the fader answers to none of them, because
    /// where the hand left it is true at every position. Sending it as a
    /// stamped ramp put it under those laws: a wrap re-renders frames below the
    /// ramp's start, and a ramp asked for a value there gives the level it
    /// started from, so the seam clicked and the next pass played at the
    /// pre-gesture level.
    ///
    /// A drag is a stream of these, and each one re-aims the same smoother from
    /// the level it has reached. Nothing queues, so no gesture rate can overrun
    /// the engine.
    pub(in crate::scheduler) fn handle_set_master_gain(
        &mut self,
        value: f32,
        smoothing: f32,
    ) -> Option<RetiredGraphObjects> {
        self.timeline.set_master_fader_target(value, smoothing);
        None
    }

    pub(in crate::scheduler) fn handle_set_pan_law(
        &mut self,
        pan_law: PanLaw,
        smoothing: Option<f32>,
    ) -> Option<RetiredGraphObjects> {
        self.timeline
            .set_pan_law(pan_law, smoothing, self.sample_rate);
        None
    }

    /// Compact an already queued parameter tail at this fence. No value lands.
    pub(in crate::scheduler) fn handle_hold_device_param(
        &mut self,
        effect_id: usize,
        param: DeviceParamTarget,
        at_frame: u64,
    ) -> Option<RetiredGraphObjects> {
        if let Some(slot) = self.effect_index.lookup(effect_id) {
            let effect = &mut self.effects[slot];
            effect.pending_params.hold(param, at_frame);
            if effect.pending_params.is_empty() {
                self.parameter_work.remove(slot);
            }
        } else {
            self.timeline.record_unknown_target();
        }
        None
    }

    pub(in crate::scheduler) fn handle_hosted_parameter_touch(
        &mut self,
        effect_id: usize,
        request: TouchRequest,
        receipt: Arc<TouchReceipt>,
    ) -> Option<RetiredGraphObjects> {
        let frame = self.playhead_frames;
        let sample_rate = f64::from(self.sample_rate);
        let placement = TouchPlacement {
            frame,
            loop_wraps: self.loop_wraps,
            beat: self
                .transport_maps
                .as_ref()
                .map_or(0.0, |maps| maps.tempo.beats_at(frame, sample_rate)),
            sample_rate: self.sample_rate,
        };
        let slot = self.effect_index.lookup(effect_id);
        let processing_available = slot
            .and_then(|slot| self.effects.get(slot))
            .is_some_and(|effect| !effect.receives_no_block());
        let plugin = slot
            .and_then(|slot| self.effects.get_mut(slot))
            .and_then(|effect| match &mut effect.instance {
                PluginCore::Native(plugin) => Some(plugin.as_mut()),
                _ => None,
            });
        let result = self.hosted_touches.apply(
            effect_id,
            request,
            plugin,
            self.transport.is_playing && self.transport_maps.is_some(),
            processing_available,
            placement,
        );
        if result.refusal.is_none() && request.operation != TouchOperation::Write {
            if let Some(slot) = slot {
                self.effects[slot].pending_params.hold(
                    DeviceParamTarget::Hosted {
                        id: request.parameter_id,
                    },
                    0,
                );
                if self.effects[slot].pending_params.is_empty() {
                    self.parameter_work.remove(slot);
                }
            }
        }
        receipt.publish(result);
        Some(RetiredGraphObjects::hosted_touch(receipt))
    }

    /// A time-stamped change to a device parameter — a built-in's, addressed
    /// without a name, or a hosted plugin's, addressed by the plugin's own id
    /// ([`DeviceParamTarget`]) — so consuming the command frees nothing on the
    /// audio thread.
    ///
    /// Unlike [`GraphCommand::AutomateParam`] this applies at the block
    /// boundary rather than at a sample offset: a device owns its own
    /// parameter smoothing, and neither a built-in nor a hosted plugin's
    /// queue exposes a sample-addressed set.
    pub(in crate::scheduler) fn handle_automate_device_param(
        &mut self,
        effect_id: usize,
        param: DeviceParamTarget,
        value: f64,
        at_frame: u64,
    ) -> Option<RetiredGraphObjects> {
        match self.effect_index.lookup(effect_id) {
            Some(slot) => {
                if let Some(effect) = self.effects.get_mut(slot) {
                    if !effect.pending_params.schedule(DeviceParamEvent {
                        param,
                        value,
                        at_frame,
                    }) {
                        self.timeline.record_automation_queue_overflow();
                    } else {
                        self.parameter_work.insert(slot);
                    }
                }
            }
            None => self.timeline.record_unknown_target(),
        }
        None
    }
}
