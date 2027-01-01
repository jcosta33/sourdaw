//! Transport, loop and command-channel handlers over the scheduler.

use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::commands::protocol::LoopInstallMode;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::engine::AudioScheduler;
use crate::timeline::LoopPass;
use crate::transport_map::AuthoredLoopBounds;
use crate::transport_map::LoopRegion;
use crate::transport_map::TransportMaps;
use rtrb::Consumer;
use rtrb::Producer;

impl AudioScheduler {
    /// The plugin-transport path's write, and the **owner of tempo and time
    /// signature**: it assigns the whole state, so it is the only command that
    /// may carry them. The graph transport writes playback state through
    /// [`GraphCommand::SetTransportPlayback`] instead, which leaves tempo and
    /// time signature untouched — the two paths drive one live engine and must
    /// not fight over fields only one of them knows.
    pub(in crate::scheduler) fn handle_set_transport(
        &mut self,
        state: TransportState,
    ) -> Option<RetiredGraphObjects> {
        if !state.is_playing {
            self.hosted_touches.clear();
            self.stop_playback();
        }
        self.begin_entry_pass_on_start(state.is_playing);
        self.transport = state;
        None
    }

    /// The graph transport's write: playback state and song position only.
    ///
    /// Tempo, time signature and their derived beat position belong to the
    /// plugin-transport path ([`GraphCommand::SetTransport`]); this command
    /// merges into the live transport rather than assigning it, so a graph
    /// batch that starts playback can never reset a 174 BPM session to the
    /// 120 BPM engine default. The beat position is re-derived from the
    /// retained tempo so plugins keep a consistent (seconds, beats) pair.
    pub(in crate::scheduler) fn handle_set_transport_playback(
        &mut self,
        is_playing: bool,
        song_pos_seconds: f64,
    ) -> Option<RetiredGraphObjects> {
        // Same stop law as `SetTransport` above; the difference is
        // ownership. This is the graph transport's write, and it
        // merges: tempo and time signature belong to the
        // plugin-transport path and survive untouched, so a graph
        // batch that starts playback never resets a session to
        // the 120 BPM engine default. Beats re-derive from the
        // retained tempo so plugins keep a consistent
        // (seconds, beats) pair.
        if !is_playing {
            self.hosted_touches.clear();
            self.stop_playback();
        }
        self.begin_entry_pass_on_start(is_playing);
        self.transport.is_playing = is_playing;
        self.transport.song_pos_seconds = song_pos_seconds;
        self.transport.song_pos_beats = song_pos_seconds * self.transport.tempo / 60.0;
        None
    }

    /// Install the arrangement's tempo and time-signature maps — the third
    /// owner in the transport ownership law, and the authority for tempo,
    /// meter and beat position at the playhead while it is installed.
    ///
    /// The maps arrive as one already-built box on the same contract as
    /// [`GraphCommand::AddPlugin`]: the audio thread swaps the box in and
    /// hands the one it replaced to the retirement channel, and never builds
    /// or frees one. Building them control-side is also what makes
    /// the per-block lookup a binary search rather than an integral — see
    /// [`crate::transport_map::TempoMap`].
    pub(in crate::scheduler) fn handle_set_transport_maps(
        &mut self,
        maps: Box<TransportMaps>,
    ) -> Option<RetiredGraphObjects> {
        if maps.sample_rate == f64::from(self.sample_rate) {
            self.authored_loop = None;
            self.transport_maps.replace(maps)
        } else {
            Some(maps)
        }
        .map(RetiredGraphObjects::transport_maps)
    }

    /// Install one rate-bound map and its physical and authored loop together.
    pub(in crate::scheduler) fn handle_install_transport_maps(
        &mut self,
        maps: Box<TransportMaps>,
        region: LoopRegion,
        authored_loop: Option<AuthoredLoopBounds>,
        mode: LoopInstallMode,
    ) -> Option<RetiredGraphObjects> {
        if maps.sample_rate != f64::from(self.sample_rate) {
            return Some(RetiredGraphObjects::transport_maps(maps));
        }
        let authored =
            authored_loop.filter(|bounds| maps.supports_loop_projection(region, *bounds));
        if mode == LoopInstallMode::PreparedContinuity {
            self.reproject_prepared_loop(&maps, region, authored);
        }
        self.set_loop_region(region, authored);
        self.transport_maps
            .replace(maps)
            .map(RetiredGraphObjects::transport_maps)
    }

    /// State the loop region and whether the transport honours it.
    ///
    /// Fixed-size and `Copy`, so it crosses the ring like any other scalar
    /// command. The engine closes the seam itself, inside the callback that
    /// reaches it, because only the thread that owns the playhead knows which
    /// frame the region ends on.
    pub(in crate::scheduler) fn handle_set_loop_region(
        &mut self,
        region: LoopRegion,
    ) -> Option<RetiredGraphObjects> {
        self.set_loop_region(region, None);
        None
    }

    fn set_loop_region(&mut self, region: LoopRegion, authored: Option<AuthoredLoopBounds>) {
        // A changed region starts a new entry pass; a restatement retains it.
        if region != self.loop_region {
            self.loop_pass = LoopPass::Entry;
            self.timeline.advance_window_playback_epoch();
        }
        self.loop_region = region;
        self.authored_loop = authored;
    }

    fn reproject_prepared_loop(
        &mut self,
        maps: &TransportMaps,
        region: LoopRegion,
        authored: Option<AuthoredLoopBounds>,
    ) {
        let Some(bounds) = authored else {
            return;
        };
        if self.authored_loop != Some(bounds) || !self.transport.is_playing {
            return;
        }
        let Some(old_end) = self.loop_region.active_end() else {
            return;
        };
        let Some(new_end) = region.active_end() else {
            return;
        };
        let frame = self.playhead_frames;
        if frame < self.loop_region.start_frame || frame >= old_end || frame < new_end {
            return;
        }
        let Some(old_maps) = self.transport_maps.as_ref() else {
            return;
        };
        let rate = f64::from(self.sample_rate);
        let old_start_beat = old_maps.tempo.beats_at(self.loop_region.start_frame, rate);
        let old_end_beat = old_maps.tempo.beats_at(old_end, rate);
        let beat = old_maps.tempo.beats_at(frame, rate);
        let new_start_beat = maps.tempo.beats_at(region.start_frame, rate);
        let new_end_beat = maps.tempo.beats_at(new_end, rate);
        if !old_start_beat.is_finite()
            || !old_end_beat.is_finite()
            || old_end_beat <= old_start_beat
            || !beat.is_finite()
            || !new_start_beat.is_finite()
            || !new_end_beat.is_finite()
            || new_end_beat <= new_start_beat
        {
            return;
        }
        let target = beat.clamp(new_start_beat, new_end_beat);
        if let Some(projected) = maps.tempo.frame_at_beat(target, rate) {
            self.playhead_frames = projected.clamp(region.start_frame, new_end - 1);
        }
    }

    /// Shadow the monitor: keep rendering, contribute nothing to the OS
    /// output.
    ///
    /// A *session mode*, deliberately not the master fader. `true` writes the
    /// device buffer as true zeros at the one place the engine's audio becomes
    /// the device's (`crate::audio_thread`); everything upstream is untouched,
    /// so the timeline still renders block-accurately, the playhead still
    /// advances, loop seams still close on their sample and the transport maps
    /// still govern. That is what lets a native session hold a live programme
    /// while another engine remains the path a musician hears.
    ///
    /// Two consequences of siting the gate at the device boundary, both
    /// intended. An offline render ([`crate::offline::OfflineRenderer`]) never
    /// sees it — a bounce is not a monitor, and a shadowed session must still
    /// export its mix. And lifting the gate steps rather than fades: the
    /// change lands at the block boundary that drains this command, so a
    /// cutover from a non-zero programme is a discontinuity. Ramping that edge
    /// belongs to the slice that makes the cutover a musician-facing gesture.
    pub(in crate::scheduler) fn handle_set_monitor_shadow(
        &mut self,
        shadowed: bool,
    ) -> Option<RetiredGraphObjects> {
        self.monitor_shadowed = shadowed;
        None
    }

    /// Adopt a new command consumer and retirement producer — the engine side
    /// of a control-side ring reallocation ([`crate::EngineHandle`] provisions
    /// capacity from batch size, so ring capacity never bounds an admitted
    /// batch).
    ///
    /// This fence is by construction the last element the old ring ever
    /// carries, so popping it means the old ring is drained dry. The callback
    /// does pointer work only: both new ends were allocated control-side and
    /// cross the ring inside this element (rtrb's own release/acquire on the
    /// element is the happens-before), and the old consumer leaves over the
    /// retirement channel — dropping it here would free the old ring's heap
    /// on the audio thread.
    pub(in crate::scheduler) fn handle_swap_command_channel(
        &mut self,
        commands: Consumer<GraphCommand>,
        retired_tx: Producer<RetiredGraphObjects>,
    ) -> Option<RetiredGraphObjects> {
        // Adopt the retirement producer first so the old
        // consumer's retirement below crosses the *new* ring —
        // the old one may be full, the new one is fresh and
        // provisioned. Dropping the old producer here only
        // decrements its Arc: the reclaimer still holds the old
        // ring's consumer, so no heap is freed on this thread.
        drop(std::mem::replace(&mut self.retired_tx, retired_tx));
        let old_rx = std::mem::replace(&mut self.command_rx, commands);
        // This fence was the old ring's last element (the control
        // side stops pushing to a ring once it publishes the
        // swap), so the old ring is drained dry; only the
        // consumer's own heap remains, and it leaves over the
        // retirement channel rather than being freed here.
        Some(RetiredGraphObjects::swapped_consumer(old_rx))
    }
}
