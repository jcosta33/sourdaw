//! The graph command protocol and the carrier that returns what commands give up.

//! The two definitions are one owner: swapping the command channel carries a retirement
//! producer, and a retirement carrier carries queued commands. Co-locating them keeps the
//! protocol acyclic and its public paths unchanged.

use crate::midi::note_store::MidiNoteStore;
use crate::midi::note_store::TimedMidiNote;
use crate::midi::stored_pedals::LiveHolds;
use crate::midi_fx::MidiFx;
use crate::midi_fx::MidiFxParam;
use crate::pdc::CompensationDelay;
use crate::plugin_slot::MidiControlEvent;
use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::NativePlugin;
use crate::plugin_slot::TransportState;
use crate::scheduler::devices::effects::grinder::GrinderModelUpdate;
use crate::scheduler::devices::instruments::grand_boule::constants::GrandBoulePreviewEvent;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::retirement::drop_safely;
use crate::timeline::AutomationTarget;
use crate::timeline::AutomationWrite;
use crate::timeline::ChainEntry;
use crate::timeline::ClapAuxReturnRoutes;
use crate::timeline::ClipPlacement;
use crate::timeline::ClipPlayback;
use crate::timeline::DetectorRoute;
use crate::timeline::DeviceParam;
use crate::timeline::DeviceParamTarget;
use crate::timeline::RetiredTimelineObject;
use crate::timeline::RouteTarget;
use crate::timeline::SendTap;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineGraph;
use crate::timeline::TimelineTrack;
use crate::timeline::TimelineVca;
use crate::transport_map::LoopRegion;
use crate::transport_map::TransportMaps;
use daw_dsp::grinder::nam::native_admission::NativePreparedNam;
use rtrb::Consumer;
use rtrb::Producer;

/// Commands sent from the UI/main thread to the audio thread (lock-free via rtrb).
pub enum GraphCommand {
    // Built-in effects
    /// Register a built-in effect, already built control-side
    AddEffect(usize, PluginCore, Option<Box<MidiNoteStore>>),
    /// Register a built-in effect, already built control-side, detached from
    AddDetachedEffect(usize, PluginCore, Option<Box<MidiNoteStore>>),
    SetParam(usize, DeviceParam, f32),
    /// Apply the prepared model and parameters together if the request still
    SetGrinderModel {
        effect_id: usize,
        update: Box<GrinderModelUpdate>,
    },
    SetBypass(usize, bool),
    /// Drop a Bacteria body's whole modulation-assignment table.
    ClearModAssignments(usize),
    /// Add one row to a Bacteria body's modulation-assignment table.
    AddModAssignment {
        effect_id: usize,
        source_id: u8,
        target_param: u16,
        amount: f32,
    },
    /// State how many frames a device delays its own output by, so the graph
    SetEffectLatency {
        effect_id: usize,
        latency_frames: usize,
        dry_delay: Option<Box<CompensationDelay>>,
    },

    // External plugins (CLAP/VST3/AU)
    /// Register a plugin instance on the master insert chain, with the note
    AddPlugin(usize, Box<dyn NativePlugin>, Option<Box<MidiNoteStore>>),
    /// Register a hosted plugin instance, homed detached rather than on the
    AddHostedPlugin(usize, Box<dyn NativePlugin>, Box<MidiNoteStore>),
    /// Retire a registered plugin, handing the instance off the callback
    RemovePlugin(usize),

    // MIDI events (routed to a specific plugin by ID)
    /// Play one note at the head of the next block this plugin is handed.
    SendMidiNote(usize, MidiNoteEvent),
    /// Stored channel state restored at a transport edge.
    ///
    /// A play start, a locate and a loop wrap land the playhead where
    /// controllers, a pedal and a pitch bend are already in force, and the
    /// stored events that set them lie behind it. The control side states what
    /// holds there and this carries it. It is stored material, not the
    /// player's hands: the drain only banks it on the device it addresses, and
    /// the bank flushes at the drain's end behind everything the drain's edges
    /// owe (note-offs, pedal lifts, live releases), pushed as a stored render
    /// push is, so it sheds no live pedal press queued ahead of it.
    ///
    /// What reaches the buffer is tracked as stored: a pedal it presses is
    /// lifted by the next stop, locate or wrap, and a bend ends the player's
    /// wheel claim. A chased lift (a stored Reset All Controllers folds to one)
    /// never reaches a pedal the player holds. A later edge in the same drain
    /// drops the bank, and a live message queued later in the drain
    /// supersedes the chase it outdates ([`live_message_supersedes_chase`]).
    /// A note is not chase state and is dropped. A device that receives no
    /// block drops it at the door, untracked. A chase arriving with the
    /// device's bank full is refused and counted as an event-buffer overflow.
    // Slice C (#7685 follow-up): the 128-event bank truncates silently.
    ChaseMidi(usize, MidiNoteEvent),
    /// Let go the pedals and the wheel the player holds live on every hosted
    ReleaseLiveHolds {
        channels: u16,
        holds: LiveHolds,
    },
    /// Address a Grand Boule preview to the exact registered effect ID.
    SendGrandBoulePreview(usize, GrandBoulePreviewEvent),
    /// Apply one live controller message to this plugin.
    SendMidiControl(usize, MidiControlEvent),
    /// Write a batch of timeline-addressed notes into a plugin's note store.
    ScheduleMidiNotes {
        plugin_id: usize,
        notes: Box<[TimedMidiNote]>,
    },
    /// Drop every stored note in the half-open frame window
    ClearMidiNotes {
        plugin_id: usize,
        from_frame: u64,
        to_frame: u64,
    },

    // MIDI FX
    /// Add a user MIDI FX, already built control-side
    AddMidiFx(usize, Box<dyn MidiFx>),
    /// Take the instance at one chain slot out of its effect, handing it to
    RemoveMidiFx(usize, usize), // effect_id, fx slot
    /// Set one parameter of one chained MIDI FX, addressed without a name:
    SetMidiFxParam(usize, usize, MidiFxParam, f32),

    // Transport state (global, affects all plugins)
    //
    /// The plugin-transport path's write, and the **owner of tempo and time
    SetTransport(TransportState),
    /// The graph transport's write: playback state and song position only.
    SetTransportPlayback {
        is_playing: bool,
        song_pos_seconds: f64,
    },
    /// Install the arrangement's tempo and time-signature maps — the third
    SetTransportMaps(Box<TransportMaps>),
    /// State the loop region and whether the transport honours it.
    SetLoopRegion(LoopRegion),

    /// Shadow the monitor: keep rendering, contribute nothing to the OS
    SetMonitorShadow(bool),

    /// Fence announcing that the next `commands` elements on the ring are one
    BeginBatch {
        commands: usize,
    },
    /// Adopt a new command consumer and retirement producer — the engine side
    SwapCommandChannel {
        commands: Consumer<GraphCommand>,
        retired_tx: Producer<RetiredGraphObjects>,
    },

    // Timeline graph
    //
    // Every variant that brings heap memory into the graph carries it already
    // built (`Box<TimelineTrack>`, `Box<TimelineBus>`, `Box<TimelineClip>`),
    // because the audio thread applies these commands and may neither allocate
    // the buffers nor free them. Everything else is `Copy`, so consuming a
    // command never runs a destructor on the callback.
    /// Add a track built on the control thread. A colliding id or a full graph
    AddTrack(Box<TimelineTrack>),
    /// Remove a track and retire it with every clip it owns. Its device-chain
    RemoveTrack(usize),
    SetTrackOutput(usize, RouteTarget),
    SetDetectorRoute(Option<DetectorRoute>),
    SetClapAuxReturns(ClapAuxReturnRoutes),
    /// Include the native capture feed at this track's input.
    SetTrackInputMonitoring(usize, bool),
    ReleaseTrackInputCarrier(usize),
    /// Close or open the post-fader mute gate.
    SetTrackMute(usize, bool),
    /// Close or open the pre-fader solo gate — the gate that silences the
    SetTrackSoloGate(usize, bool),
    SetTrackSolo(usize, bool),
    SetTrackSoloSafe(usize, bool),
    SetTrackVca(usize, Option<usize>),
    /// Splice an effect into a track's device chain at `index`, clamped to the
    InsertTrackDevice {
        track_id: usize,
        entry: ChainEntry,
        index: usize,
        hold: Option<Box<CompensationDelay>>,
    },
    /// Take an effect out of a track's chain. The effect stays registered and
    RemoveTrackDevice {
        track_id: usize,
        effect_id: usize,
    },
    /// Take an effect out of a track's chain and retire it in the same drain
    RemoveTrackDeviceRetired {
        track_id: usize,
        effect_id: usize,
    },
    /// Splice an effect into a *bus's* device chain, on the same contract as
    InsertBusDevice {
        bus_id: usize,
        entry: ChainEntry,
        index: usize,
        hold: Option<Box<CompensationDelay>>,
    },
    /// Take an effect out of a bus's chain, on the same contract as
    RemoveBusDevice {
        bus_id: usize,
        effect_id: usize,
    },
    /// Take an effect out of a bus's chain and retire it in the same drain
    RemoveBusDeviceRetired {
        bus_id: usize,
        effect_id: usize,
    },
    /// Add a send from a track to a bus at the given tap. A pre-fader send
    AddSend {
        track_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    },
    RemoveSend {
        track_id: usize,
        bus_id: usize,
    },
    /// Add a send from the bus `source_bus_id` into the bus `bus_id`, on the
    AddBusSend {
        source_bus_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    },
    RemoveBusSend {
        source_bus_id: usize,
        bus_id: usize,
    },
    AddBus(Box<TimelineBus>),
    RemoveBus(usize),
    SetBusOutput(usize, RouteTarget),
    /// Close or open the post-fader mute gate on a bus.
    SetBusMute(usize, bool),
    /// Close or open a bus's pre-fader solo gate — the same law as
    SetBusSoloGate(usize, bool),
    SetBusSolo(usize, bool),
    SetBusSoloSafe(usize, bool),
    SetBusVca(usize, Option<usize>),
    AddVca(TimelineVca),
    RemoveVca(usize),
    /// Set immediate VCA gain and clear any active or pending `VcaGain` automation.
    SetVcaGain(usize, f32),
    SetVcaMute(usize, bool),
    SetVcaSolo(usize, bool),
    /// Add a clip, with its decoded material, to a track.
    AddClip(usize, Box<TimelineClip>),
    RemoveClip(usize, usize),
    /// Move or trim a clip. Non-destructive: only the window onto the source
    SetClipPlacement(usize, usize, ClipPlacement),
    /// Re-state a clip's level, its fades and its rate. Non-destructive in the
    SetClipPlayback(usize, usize, ClipPlayback),

    // Timeline transport and automation
    /// Place the playhead at an absolute timeline frame. The playhead advances
    SeekFrames(u64),
    /// A change to a mixer parameter, and how it joins whatever that parameter
    AutomateParam {
        target: AutomationTarget,
        write: AutomationWrite,
    },
    /// Aim the master fader at `value`, approaching it by `smoothing` of the
    SetMasterGain {
        value: f32,
        smoothing: f32,
    },
    /// A time-stamped change to a device parameter — a built-in's, addressed
    AutomateDeviceParam {
        effect_id: usize,
        param: DeviceParamTarget,
        value: f64,
        at_frame: u64,
    },
    /// Compact an already queued parameter tail at this fence. No value lands.
    HoldDeviceParam {
        effect_id: usize,
        param: DeviceParamTarget,
        at_frame: u64,
    },

    /// Put a registered plugin on the engine's native input bus, so the
    RegisterCaptureConsumer(usize),
    /// Take a plugin off the input bus. An id the bus does not hold is a
    UnregisterCaptureConsumer(usize),
}

/// Everything the audio thread gives up for reclamation off the callback.
///
/// Public only because [`GraphCommand::SwapCommandChannel`] carries a
/// `Producer` of these across the public command vocabulary; the fields and
/// constructors stay crate-private.
pub struct RetiredGraphObjects {
    pub(in crate::scheduler) grinder_update: Option<Box<GrinderModelUpdate>>,
    pub(in crate::scheduler) grinder_model: Option<NativePreparedNam>,
    pub(in crate::scheduler) effect: Option<ActiveEffect>,
    pub(in crate::scheduler) midi_fx: Option<Box<dyn MidiFx>>,
    /// A track, bus, or clip the graph gave up. Each owns sample buffers, so
    /// dropping one on the callback is exactly the free ADR 0020 forbids.
    pub(in crate::scheduler) timeline_object: Option<RetiredTimelineObject>,
    /// The tempo and meter maps a newer pair replaced. They own segment
    /// vectors, so they leave on the same contract as everything else here.
    pub(in crate::scheduler) transport_maps: Option<Box<TransportMaps>>,
    /// A scheduled-note batch whose entries have been copied into their
    /// store. The box is heap the control thread built, so freeing it here
    /// would be a free on the callback.
    pub(in crate::scheduler) midi_notes: Option<Box<[TimedMidiNote]>>,
    pub(in crate::scheduler) remaining_effects: Vec<ActiveEffect>,
    pub(in crate::scheduler) remaining_timeline: Option<TimelineGraph>,
    pub(in crate::scheduler) queued_commands: Vec<GraphCommand>,
    pub(in crate::scheduler) command_rx: Option<Consumer<GraphCommand>>,
}

impl RetiredGraphObjects {
    pub(in crate::scheduler) fn removed(
        effect: Option<ActiveEffect>,
        midi_fx: Option<Box<dyn MidiFx>>,
    ) -> Self {
        Self {
            grinder_update: None,
            grinder_model: None,
            effect,
            midi_fx,
            timeline_object: None,
            transport_maps: None,
            midi_notes: None,
            remaining_effects: Vec::new(),
            remaining_timeline: None,
            queued_commands: Vec::new(),
            command_rx: None,
        }
    }

    pub(in crate::scheduler) fn timeline(object: RetiredTimelineObject) -> Self {
        let mut retired = Self::removed(None, None);
        retired.timeline_object = Some(object);
        retired
    }

    pub(in crate::scheduler) fn effect(effect: ActiveEffect) -> Self {
        Self::removed(Some(effect), None)
    }

    pub(in crate::scheduler) fn midi_fx(midi_fx: Box<dyn MidiFx>) -> Self {
        Self::removed(None, Some(midi_fx))
    }

    pub(in crate::scheduler) fn transport_maps(maps: Box<TransportMaps>) -> Self {
        let mut retired = Self::removed(None, None);
        retired.transport_maps = Some(maps);
        retired
    }

    pub(in crate::scheduler) fn midi_notes(notes: Box<[TimedMidiNote]>) -> Self {
        let mut retired = Self::removed(None, None);
        retired.midi_notes = Some(notes);
        retired
    }

    /// The old command consumer a channel swap replaced. Its producer was
    /// dropped control-side when the swap was published, so the reclaimer's
    /// drain-until-abandoned loop terminates promptly.
    pub(in crate::scheduler) fn swapped_consumer(command_rx: Consumer<GraphCommand>) -> Self {
        let mut retired = Self::removed(None, None);
        retired.command_rx = Some(command_rx);
        retired
    }

    pub(in crate::scheduler) fn shutdown(
        pending: Option<Self>,
        remaining_effects: Vec<ActiveEffect>,
        remaining_timeline: TimelineGraph,
        queued_commands: Vec<GraphCommand>,
        command_rx: Option<Consumer<GraphCommand>>,
    ) -> Self {
        let mut pending = pending.unwrap_or_else(|| Self::removed(None, None));

        Self {
            grinder_update: pending.grinder_update.take(),
            grinder_model: pending.grinder_model.take(),
            effect: pending.effect.take(),
            midi_fx: pending.midi_fx.take(),
            timeline_object: pending.timeline_object.take(),
            transport_maps: pending.transport_maps.take(),
            midi_notes: pending.midi_notes.take(),
            remaining_effects,
            remaining_timeline: Some(remaining_timeline),
            queued_commands,
            command_rx,
        }
    }
}

impl Drop for RetiredGraphObjects {
    fn drop(&mut self) {
        if let Some(effect) = self.effect.take() {
            effect.reclaim();
        }
        if let Some(object) = self.timeline_object.take() {
            drop_safely(object);
        }
        for effect in self.remaining_effects.drain(..) {
            effect.reclaim();
        }
        if let Some(timeline) = self.remaining_timeline.take() {
            drop_safely(timeline);
        }
        for command in self.queued_commands.drain(..) {
            drop_safely(command);
        }
        if let Some(mut command_rx) = self.command_rx.take() {
            loop {
                while let Ok(command) = command_rx.pop() {
                    drop_safely(command);
                }
                if command_rx.is_abandoned() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
    }
}
