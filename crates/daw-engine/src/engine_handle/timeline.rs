use super::CommandError;
use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
use crate::scheduler::GraphCommand;
use crate::timeline::AutomationTarget;
use crate::timeline::AutomationWrite;
use crate::timeline::ChainEntry;
use crate::timeline::ClipPlacement;
use crate::timeline::ClipPlayback;
use crate::timeline::DeviceParam;
use crate::timeline::DeviceParamTarget;
use crate::timeline::PanLaw;
use crate::timeline::RouteTarget;
use crate::timeline::SendTap;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
use crate::timeline::TimelineVca;
use crate::EngineHandle;
use std::sync::Arc;

impl EngineHandle {
    /// Add a timeline track.
    ///
    /// The track is built here, on the control thread, with every buffer it
    /// will ever need already sized, because the audio thread that installs it
    /// may not allocate.
    pub fn add_track(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::AddTrack(TimelineTrack::new(id)))
    }

    /// Remove a track. It leaves the audio thread over the retirement channel
    /// with every clip it owns; its devices stay loaded but stop processing
    /// until they are placed on another track or removed.
    pub fn remove_track(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveTrack(id))
    }

    /// Route a track's output at the master, a bus, or another track.
    pub fn set_track_output(&mut self, id: usize, target: RouteTarget) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackOutput(id, target))
    }

    /// Mute a track. The mute sits after the fader and before the panner, so a
    /// pre-fader send keeps feeding its bus — the behaviour a cue or monitor
    /// mix depends on.
    pub fn set_track_mute(&mut self, id: usize, muted: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackMute(id, muted))
    }

    /// Bypass the project-wide pan law for a single track (stays at -3 dB).
    pub fn set_track_pan_law_bypass(
        &mut self,
        id: usize,
        bypassed: bool,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackPanLawBypass(id, bypassed))
    }

    /// Set the project-wide pan law applied across tracks and buses.
    pub fn set_pan_law(
        &mut self,
        pan_law: PanLaw,
        smoothing: Option<f32>,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetPanLaw { pan_law, smoothing })
    }

    /// Close or open a track's pre-fader solo gate — the gate that silences
    /// the tracks the engineer is not soloing. It sits ahead of the send taps,
    /// so a gated track stops feeding its cue and return buses too, which is
    /// what mute deliberately does not do.
    pub fn set_track_solo_gate(&mut self, id: usize, gated: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackSoloGate(id, gated))
    }

    pub fn set_track_direct_output_mute(
        &mut self,
        id: usize,
        muted: bool,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackDirectOutputMute(id, muted))
    }

    pub fn set_track_solo(&mut self, id: usize, soloed: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackSolo(id, soloed))
    }

    pub fn set_track_solo_safe(&mut self, id: usize, solo_safe: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackSoloSafe(id, solo_safe))
    }

    pub fn set_track_vca(
        &mut self,
        track_id: usize,
        vca_id: Option<usize>,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetTrackVca(track_id, vca_id))
    }

    /// Splice an already registered effect into a track's device chain.
    ///
    /// The line that holds a generator to the depth of the strip's input is
    /// built here, on the control thread, because the audio thread may not
    /// allocate one.
    pub fn insert_track_device(
        &mut self,
        track_id: usize,
        entry: ChainEntry,
        index: usize,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::InsertTrackDevice {
            track_id,
            entry,
            index,
            hold: entry.input_hold(),
        })
    }

    /// Take an effect out of a track's chain without unloading it. A built-in
    /// effect body returns to the master insert chain; a hosted plugin and an
    /// instrument body run nowhere until a chain takes them again, because a
    /// hosted plugin belongs to the load that created it and the master chain
    /// runs effects only.
    pub fn remove_track_device(
        &mut self,
        track_id: usize,
        effect_id: usize,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveTrackDevice {
            track_id,
            effect_id,
        })
    }

    /// Splice an already registered effect into a bus's device chain — the
    /// reverb or delay a send bus exists to host, or the instrument a bus
    /// holds on the same terms a track does, input hold included.
    pub fn insert_bus_device(
        &mut self,
        bus_id: usize,
        entry: ChainEntry,
        index: usize,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::InsertBusDevice {
            bus_id,
            entry,
            index,
            hold: entry.input_hold(),
        })
    }

    pub fn remove_bus_device(
        &mut self,
        bus_id: usize,
        effect_id: usize,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveBusDevice { bus_id, effect_id })
    }

    /// Add a send from a track to a bus at the given tap.
    ///
    /// The send's compensation delay is built here, on the control thread,
    /// because the audio thread may not allocate one.
    pub fn add_send(
        &mut self,
        track_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AddSend {
            track_id,
            bus_id,
            tap,
            level,
            delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
        })
    }

    pub fn remove_send(&mut self, track_id: usize, bus_id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveSend { track_id, bus_id })
    }

    pub fn set_send_solo_gate(
        &mut self,
        track_id: usize,
        bus_id: usize,
        gated: bool,
        settled: bool,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetSendSoloGate {
            track_id,
            bus_id,
            gated,
            settled,
        })
    }

    pub fn set_bus_send_solo_gate(
        &mut self,
        source_bus_id: usize,
        bus_id: usize,
        gated: bool,
        settled: bool,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusSendSoloGate {
            source_bus_id,
            bus_id,
            gated,
            settled,
        })
    }

    /// Add a bus. A bus may feed the master, another bus, or a track.
    pub fn add_bus(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::AddBus(TimelineBus::new(id)))
    }

    pub fn remove_bus(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveBus(id))
    }

    pub fn set_bus_output(&mut self, id: usize, target: RouteTarget) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusOutput(id, target))
    }

    /// Mute a bus. The mute sits after the fader and before the panner, the
    /// same place it sits on a track.
    pub fn set_bus_mute(&mut self, id: usize, muted: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusMute(id, muted))
    }

    /// Close or open a bus's pre-fader solo gate — the same law as
    /// [`EngineHandle::set_track_solo_gate`].
    pub fn set_bus_solo_gate(&mut self, id: usize, gated: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusSoloGate(id, gated))
    }

    pub fn set_bus_direct_output_mute(
        &mut self,
        id: usize,
        muted: bool,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusDirectOutputMute(id, muted))
    }

    pub fn set_bus_solo(&mut self, id: usize, soloed: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusSolo(id, soloed))
    }

    pub fn set_bus_solo_safe(&mut self, id: usize, solo_safe: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusSoloSafe(id, solo_safe))
    }

    pub fn set_bus_vca(
        &mut self,
        bus_id: usize,
        vca_id: Option<usize>,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetBusVca(bus_id, vca_id))
    }

    pub fn add_vca(&mut self, vca: TimelineVca) -> Result<(), CommandError> {
        self.push(GraphCommand::AddVca(vca))
    }

    pub fn remove_vca(&mut self, id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveVca(id))
    }

    pub fn set_vca_gain(&mut self, id: usize, gain: f32) -> Result<(), CommandError> {
        self.push(GraphCommand::SetVcaGain(id, gain))
    }

    pub fn set_vca_mute(&mut self, id: usize, muted: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetVcaMute(id, muted))
    }

    pub fn set_vca_solo(&mut self, id: usize, soloed: bool) -> Result<(), CommandError> {
        self.push(GraphCommand::SetVcaSolo(id, soloed))
    }

    /// Place a clip on a track. `right` may be empty for mono material, which
    /// plays to both outputs. The channels are shared source material and are
    /// never written to again: an edit moves the placement instead, and every
    /// other clip cut from the same take holds this same allocation.
    pub fn add_clip(
        &mut self,
        track_id: usize,
        clip_id: usize,
        left: Arc<[f32]>,
        right: Arc<[f32]>,
        placement: ClipPlacement,
        playback: ClipPlayback,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AddClip(
            track_id,
            TimelineClip::new(clip_id, left, right, placement, playback),
        ))
    }

    pub fn remove_clip(&mut self, track_id: usize, clip_id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::RemoveClip(track_id, clip_id))
    }

    /// Move or trim a clip without touching its source material.
    pub fn set_clip_placement(
        &mut self,
        track_id: usize,
        clip_id: usize,
        placement: ClipPlacement,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetClipPlacement(track_id, clip_id, placement))
    }

    /// Re-state a clip's level, fades and rate without touching its source
    /// material.
    pub fn set_clip_playback(
        &mut self,
        track_id: usize,
        clip_id: usize,
        playback: ClipPlayback,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::SetClipPlayback(track_id, clip_id, playback))
    }

    /// Place the playhead at an absolute timeline frame.
    pub fn seek_frames(&mut self, frame: u64) -> Result<(), CommandError> {
        self.push(GraphCommand::SeekFrames(frame))
    }

    /// Write a mixer parameter at an absolute timeline frame. The stamp is
    /// authoritative, so the same command stream renders the same automation
    /// however the blocks fall; the write's own form decides whether it joins
    /// what is queued or replaces it.
    pub fn automate_param(
        &mut self,
        target: AutomationTarget,
        write: AutomationWrite,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AutomateParam { target, write })
    }

    /// Schedule a built-in device parameter change at an absolute timeline
    /// frame.
    pub fn automate_device_param(
        &mut self,
        effect_id: usize,
        param: DeviceParam,
        value: f32,
        at_frame: u64,
    ) -> Result<(), CommandError> {
        self.push(GraphCommand::AutomateDeviceParam {
            effect_id,
            param: DeviceParamTarget::Builtin(param),
            value: f64::from(value),
            at_frame,
        })
    }
}
