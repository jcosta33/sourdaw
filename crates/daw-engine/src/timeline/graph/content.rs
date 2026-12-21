use super::super::automation::{AutomationTarget, AutomationWrite, RampedParam};
use super::super::clips::{ClipPlacement, ClipPlayback, ClipWindow, TimelineClip, MAX_TRACK_CLIPS};
use super::super::graph::SendSource;
use super::model::TimelineGraph;

impl TimelineGraph {
    /// The placement a clip currently holds, for callers proving a trim moved
    /// the window rather than the material.
    pub fn clip_placement(&self, track_id: usize, clip_id: usize) -> Option<ClipPlacement> {
        self.track(track_id)?
            .clips
            .iter()
            .find(|clip| clip.clip_id == clip_id)
            .map(|clip| clip.placement)
    }

    pub(crate) fn add_clip(
        &mut self,
        track_id: usize,
        clip: Box<TimelineClip>,
    ) -> Option<Box<TimelineClip>> {
        if !clip.playback.is_renderable() {
            self.diagnostics.record_invalid_clip_playback();
            return Some(clip);
        }
        let Some(track) = self.tracks.iter_mut().find(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return Some(clip);
        };
        if track
            .max_seen_clip_id
            .is_some_and(|bound| clip.clip_id <= bound)
            && track
                .clips
                .iter()
                .any(|existing| existing.clip_id == clip.clip_id)
        {
            self.diagnostics.record_id_collision();
            return Some(clip);
        }
        if track.clips.len() == MAX_TRACK_CLIPS {
            self.diagnostics.record_capacity_refusal();
            return Some(clip);
        }

        self.windowed_clips += usize::from(clip.has_windowed_source());
        track.max_seen_clip_id = Some(
            track
                .max_seen_clip_id
                .map_or(clip.clip_id, |bound| bound.max(clip.clip_id)),
        );
        track.clips.push_back(clip);
        None
    }

    pub(crate) fn remove_clip(
        &mut self,
        track_id: usize,
        clip_id: usize,
    ) -> Option<Box<TimelineClip>> {
        let Some(track) = self.tracks.iter_mut().find(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return None;
        };
        let clip = if track
            .clips
            .front()
            .is_some_and(|clip| clip.clip_id == clip_id)
        {
            track.clips.pop_front()
        } else {
            let Some(index) = track.clips.iter().position(|clip| clip.clip_id == clip_id) else {
                self.diagnostics.record_unknown_target();
                return None;
            };
            track.clips.remove(index)
        }?;
        if track.clips.is_empty() {
            track.max_seen_clip_id = None;
        }
        self.windowed_clips -= usize::from(clip.has_windowed_source());
        Some(clip)
    }

    /// Move or trim a clip. The source material is untouched: only the window
    /// onto it changes, so the edit is undone by restoring the placement.
    pub(crate) fn set_clip_placement(
        &mut self,
        track_id: usize,
        clip_id: usize,
        placement: ClipPlacement,
    ) {
        let Some(track) = self.tracks.iter_mut().find(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        let Some(clip) = track.clips.iter_mut().find(|clip| clip.clip_id == clip_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };

        clip.placement = placement;
        // A placed clip is whole again: a window onto a parent of another
        // length would resolve its fades against the wrong span.
        clip.window = ClipWindow {
            parent_offset: 0,
            parent_length: placement.length_frames,
        };
    }

    /// Re-state a clip's level, its fades and its rate. Non-destructive in the
    /// same way a trim is: the source material is untouched, so restoring the
    /// playback restores the edit.
    pub(crate) fn set_clip_playback(
        &mut self,
        track_id: usize,
        clip_id: usize,
        playback: ClipPlayback,
    ) {
        if !playback.is_renderable() {
            self.diagnostics.record_invalid_clip_playback();
            return;
        }
        let Some(track) = self.tracks.iter_mut().find(|track| track.id == track_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };
        let Some(clip) = track.clips.iter_mut().find(|clip| clip.clip_id == clip_id) else {
            self.diagnostics.record_unknown_target();
            return;
        };

        if clip.has_windowed_source() && playback.playback_rate != 1.0 {
            self.diagnostics.record_invalid_clip_playback();
            return;
        }
        clip.playback = playback;
    }

    /// The playback a clip currently holds, for callers proving an edit
    /// re-stated the envelope rather than the material.
    pub fn clip_playback(&self, track_id: usize, clip_id: usize) -> Option<ClipPlayback> {
        self.track(track_id)?
            .clips
            .iter()
            .find(|clip| clip.clip_id == clip_id)
            .map(|clip| clip.playback)
    }

    pub(crate) fn automate(&mut self, target: AutomationTarget, write: AutomationWrite) {
        let param = match target {
            AutomationTarget::MasterGain => Some(&mut self.master_gain),
            AutomationTarget::TrackGain(id) => self.track_mut(id).map(|track| &mut track.gain),
            AutomationTarget::TrackPan(id) => self.track_mut(id).map(|track| &mut track.pan),
            AutomationTarget::BusGain(id) => self.bus_mut(id).map(|bus| &mut bus.gain),
            AutomationTarget::BusPan(id) => self.bus_mut(id).map(|bus| &mut bus.pan),
            AutomationTarget::TrackSendLevel { track_id, bus_id } => self
                .sends_mut(SendSource::Track(track_id))
                .and_then(|sends| sends.iter_mut().find(|send| send.bus_id == bus_id))
                .map(|send| &mut send.level),
            AutomationTarget::BusSendLevel {
                source_bus_id,
                bus_id,
            } => self
                .sends_mut(SendSource::Bus(source_bus_id))
                .and_then(|sends| sends.iter_mut().find(|send| send.bus_id == bus_id))
                .map(|send| &mut send.level),
        };

        let Some(param) = param else {
            self.diagnostics.record_unknown_target();
            return;
        };

        if !param.write(write) {
            self.diagnostics.record_automation_queue_overflow();
        }
    }

    /// Hold every mixer parameter wherever it is and drop what each of them has
    /// queued — the transport-stop law.
    ///
    /// A ramp aimed at a frame the playhead is about to stop short of would
    /// otherwise keep gliding after playback ended, because the stamp on it is
    /// a timeline frame and the timeline no longer advances. Holding is the
    /// only answer that does not jump: the parameters keep the values the last
    /// rendered frame left them on.
    pub(crate) fn hold_automation(&mut self, at_frame: u64) {
        self.for_each_param(|param| param.cancel_from(at_frame));
    }

    /// Drop what a locate made stale on every mixer parameter. See
    /// [`RampedParam::cancel_from`] for the seek-and-replay law this half
    /// implements and for what the control thread owns.
    pub(crate) fn seek(&mut self, frame: u64) {
        self.for_each_param(|param| param.cancel_from(frame));
    }

    /// Visit every parameter the graph itself owns, in a fixed order, without
    /// allocating: the two graph-wide automation laws apply to all of them and
    /// neither may miss one.
    fn for_each_param(&mut self, mut visit: impl FnMut(&mut RampedParam)) {
        visit(&mut self.master_gain);
        for track in self.tracks.iter_mut() {
            visit(&mut track.gain);
            visit(&mut track.pan);
            for send in track.sends.iter_mut() {
                visit(&mut send.level);
            }
        }
        for bus in self.buses.iter_mut() {
            visit(&mut bus.gain);
            visit(&mut bus.pan);
            for send in bus.sends.iter_mut() {
                visit(&mut send.level);
            }
        }
    }
}
