//! The graph command protocol and the carrier that returns what commands give up.

//! The two definitions are one owner: swapping the command channel carries a retirement
//! producer, and a retirement carrier carries queued commands. Co-locating them keeps the
//! protocol acyclic and its public paths unchanged.

use crate::hosted_touch::{TouchReceipt, TouchRequest};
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
use crate::timeline::PanLaw;
use crate::timeline::RetiredTimelineObject;
use crate::timeline::RouteTarget;
use crate::timeline::SendTap;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineGraph;
use crate::timeline::TimelineTrack;
use crate::timeline::TimelineVca;
use crate::transport_map::AuthoredLoopBounds;
use crate::transport_map::LoopRegion;
use crate::transport_map::TransportMaps;
use daw_dsp::grinder::nam::native_admission::NativePreparedNam;
use rtrb::Consumer;
use rtrb::Producer;
use std::sync::Arc;

/// Whether a producer has prepared its programme for a same-loop continuity adjustment.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LoopInstallMode {
    KeepFrame,
    PreparedContinuity,
}

/// Commands sent from the UI/main thread to the audio thread (lock-free via rtrb).
pub enum GraphCommand {
    // Built-in effects
    /// Register a built-in effect, already built control-side
    /// ([`PluginCore::builtin`]), on the master insert chain — the crate's
    /// original chain.
    ///
    /// The command owns the instance from the push to the apply, on the same
    /// contract as [`GraphCommand::AddPlugin`]: the audio thread installs it
    /// or retires it, and never constructs or frees one.
    ///
    /// The note store travels with it, `Some` exactly for a built-in that
    /// sounds notes ([`BuiltinEffectType::sounds_notes`]). A built-in
    /// instrument is scheduled against like any hosted one, and a store built
    /// anywhere but the control thread would be an allocation on the callback.
    ///
    /// A built-in that sounds notes is refused here rather than installed,
    /// counted on [`crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot::unsupported_effect_additions`]:
    /// the master chain is effects-only, so an instrument body belongs on a
    /// track chain's generator pass instead. [`GraphCommand::AddDetachedEffect`]
    /// followed by a track splice is its registration.
    AddEffect(usize, PluginCore, Option<Box<MidiNoteStore>>),
    /// Register a built-in effect, already built control-side, detached from
    /// every chain.
    ///
    /// The graph transport's form: its effect exists only once the
    /// `InsertTrackDevice`/`InsertBusDevice` that follows it lands, and the
    /// commands cross the ring one at a time, so a callback can drain between
    /// the two. An effect registered onto the master chain in that window
    /// would render one block of the *entire mix* through a device the user
    /// put on one strip; a detached one renders nowhere until it is placed.
    ///
    /// Its note store travels with it on the same terms as
    /// [`GraphCommand::AddEffect`]'s.
    AddDetachedEffect(usize, PluginCore, Option<Box<MidiNoteStore>>),
    SetParam(usize, DeviceParam, f32),
    /// Apply the prepared model and parameters together if the request still
    /// owns this Grinder. The update leaves through off-callback reclamation
    /// whether or not it applies.
    SetGrinderModel {
        effect_id: usize,
        update: Box<GrinderModelUpdate>,
    },
    SetBypass(usize, bool),
    /// Drop a Bacteria body's whole modulation-assignment table.
    ///
    /// Addresses the same effect id [`GraphCommand::SetParam`] does. The
    /// table has no per-entry removal on either host, so a live replacement —
    /// an edit, an undo, a patch reload — always opens with this before
    /// [`GraphCommand::AddModAssignment`] re-adds whatever rows survive,
    /// exactly as `BacteriaNode`'s worklet protocol does on the Web Audio
    /// carrier. An id naming no body at all is skipped silently. An id naming
    /// a Bacteria body clears its table. An id naming a body of a non-Bacteria
    /// type is counted as an unmapped [`GraphCommand::SetParam`]
    /// (`record_unmapped_set_param_call`): no allocation and no lock either way,
    /// because [`BacteriaBody::clear_mod_assignments`] forwards to an engine
    /// method that only clears a preallocated table.
    ClearModAssignments(usize),
    /// Add one row to a Bacteria body's modulation-assignment table.
    ///
    /// Carries no `Vec`, `Box`, or `String`: `source_id` and `target_param`
    /// are the engine's own small integer grammar and `amount` is the scaled
    /// offset, so the whole row is stack-sized and applying or dropping it
    /// allocates nothing. Treated the same way [`GraphCommand::ClearModAssignments`]
    /// treats an unknown id: an id naming no body at all is skipped silently,
    /// one naming a Bacteria body adds the row, and one naming a non-Bacteria
    /// type is counted as an unmapped call, for the same reason
    /// `ClearModAssignments` is. `BacteriaEngine::add_mod_assignment` also
    /// silently ignores a row past its own 64-row ceiling or naming a source
    /// or target outside its tables, so a batch that oversends still lands
    /// exactly 64 rows rather than aborting the callback.
    AddModAssignment {
        effect_id: usize,
        source_id: u8,
        target_param: u16,
        amount: f32,
    },
    /// State how many frames a device delays its own output by, so the graph
    /// can hold everything that arrives at a summing point beside it back to
    /// the same depth.
    ///
    /// `latency_frames` is the device's own claim, uncorrected: it is what the
    /// arrivals are computed from and what the diagnostics report, and the
    /// compensation ceiling is applied where a delay is aimed rather than here.
    /// `dry_delay` is the line that runs in the device's place while it is
    /// bypassed, built on the control thread because the audio thread may
    /// neither build one nor free one. A device whose latency
    /// stands through its own bypass is shipped one exactly when the figure is
    /// non-zero ([`crate::pdc::CompensationDelay::for_latency`]); a body whose
    /// figure follows its own bypass is shipped none at all, because it
    /// declares 0 on the one pass a dry line is read on and the bypassed pass
    /// is then already the identity. The line this command replaces leaves
    /// over the retirement channel.
    SetEffectLatency {
        effect_id: usize,
        latency_frames: usize,
        dry_delay: Option<Box<CompensationDelay>>,
    },

    // External plugins (CLAP/VST3/AU)
    /// Register a plugin instance on the master insert chain, with the note
    /// store it plays from.
    ///
    /// The store is `Some` for an instrument and `None` for everything else.
    /// A device with no store refuses [`GraphCommand::ScheduleMidiNotes`] and
    /// counts the refusal, which is the honest answer for a body that has
    /// nothing to sound a note with; building one on the audio thread instead
    /// is the allocation the audio thread may not perform.
    AddPlugin(usize, Box<dyn NativePlugin>, Option<Box<MidiNoteStore>>),
    /// Register a hosted plugin instance, homed detached rather than on the
    /// master insert chain.
    ///
    /// A hosted instance belongs to the load that created it. Homed on the
    /// master chain it would render the whole mix through that instance the
    /// moment a user took it off a strip; homed detached, releasing it from a
    /// chain returns it to a placement that runs nowhere.
    ///
    /// Its note store travels with it, unconditionally: a hosted instance is
    /// the route every external instrument arrives on, and one registered
    /// without a store could never be scheduled against.
    AddHostedPlugin(usize, Box<dyn NativePlugin>, Box<MidiNoteStore>),
    /// Retire a registered plugin, handing the instance off the callback
    /// thread.
    RemovePlugin(usize),

    // MIDI events (routed to a specific plugin by ID)
    /// Play one note at the head of the next block this plugin is handed.
    ///
    /// The live path: a note struck on a keyboard has no timeline position to
    /// stamp it against, so it is delivered as soon as the plugin renders and
    /// its `frame_offset` is zero. A note that does have a position is written
    /// with [`GraphCommand::ScheduleMidiNotes`] instead.
    ///
    /// The note joins the device's live sounding set, and a stop or a locate
    /// releases it exactly as it releases a stored note, rather than leaving
    /// the key down for the rest of the session. A loop wrap does not: the
    /// seam strands a scheduled note-off and strands nothing a player's hands
    /// are on, and no DAW cuts live input where a region starts again.
    ///
    /// A device nothing hands a block to keeps the release it owes instead of
    /// spending it on a buffer discarded unread, and pays it at the head of
    /// the first block it is handed once it runs again.
    ///
    /// The channel and note are still not checked against the addresses that
    /// set refuses. An unaddressable one is sounded and simply not tracked,
    /// which is the law `ActiveEffect::enqueue_midi` states: such a note-on
    /// reaches the base member channel, and only a note-off naming that
    /// channel lifts it.
    ///
    /// A channel message sent this way is the player's own controller, bend or
    /// pressure. A pedal it presses is the player's foot: noted apart from the
    /// stored pedals, once the instrument has been handed it, so no stop,
    /// locate or wrap lifts it; the player's lift, Reset All Controllers and
    /// All Notes Off end the claim ([`StoredPedals::queue_live`]). A press a
    /// bypass discarded or a full buffer shed claims nothing. A lift or Reset
    /// All Controllers the device refuses still ends the claim, and each pedal
    /// it covered that the instrument has down from a live press is lifted at
    /// the head of the first block the device is next handed. A refused bend
    /// is owed the same way as the channel's latest refused position, and a
    /// refused Reset All Controllers owes a centred one
    /// ([`StoredPedals::refuse_live`]). A queue a bypass or a removal discards
    /// before the device reads it owes the same.
    ///
    /// A controller or channel pressure the device refuses, a discard takes
    /// or a full buffer sheds is owed as its latest value
    /// ([`LiveControllers`]), except the pedals, the channel mode messages and
    /// the parameter family (6, 38, 96 to 101), which are messages to a state
    /// machine and are never replayed as a latest value. Input that stops
    /// reaching the device lifts nothing on its own: [`Self::ReleaseLiveHolds`]
    /// lets the player's holds go.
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
    ChaseMidi(usize, MidiNoteEvent),
    /// Let go the pedals and the wheel the player holds live on every hosted
    /// instrument, for the MIDI channels whose bit is set in `channels` (bit
    /// `n` is channel `n`) and the holds `holds` names.
    ///
    /// For each channel and pedal selected, the player's hold is their claim
    /// on it: a standing one, or a live press still queued. It is let go as
    /// if the player had sent that pedal's lift (CC value 0) through
    /// [`Self::SendMidiNote`]: owed releases are paid first, then the lift is
    /// queued, or refused and owed when the device receives no block, and
    /// paid at the first block it is handed again. Where the player holds
    /// nothing, nothing is sent: a stored press the player does not hold is
    /// the store's, and a stop lifts it. Where stored playback holds the pedal
    /// too, only the claim ends and no lift is sent, so the arrangement's own
    /// press stays down until its lift, or the next edge, raises it.
    ///
    /// The wheel is let go the same way, as a centred bend, where the
    /// latest position known (queued, owed, or the player's claim) is off
    /// centre; an owed bend is replaced by the centred one.
    ///
    /// It is processed at its place in the drain, so a live press or bend sent
    /// after it lands after it and supersedes it.
    ///
    /// There is no device address, deliberately. Live input reaches exactly one
    /// target at a time, and the only channel message that sets a live claim
    /// is the native `send-midi-channel` mapping, which has one producer in the
    /// app, that single input target. Releasing every device's live claims
    /// therefore releases exactly that input's holds, and a device address
    /// could be stale after a sink move or a teardown.
    ReleaseLiveHolds {
        channels: u16,
        holds: LiveHolds,
    },
    /// Address a Grand Boule preview to the exact registered effect ID.
    /// Preview events land in graph command order at the head of the body's
    /// next rendered block, before the ordinary MIDI appended at render time.
    SendGrandBoulePreview(usize, GrandBoulePreviewEvent),
    /// Apply one live controller message to this plugin.
    ///
    /// The live path for a pedal on a built-in body. A hosted instrument takes
    /// its live controllers as raw channel messages over
    /// [`Self::SendMidiNote`] instead.
    ///
    /// Nothing is queued. A controller is a state write on the instance rather
    /// than a sounded event, so it applies at the head of the block that drains
    /// this command — ahead of every note that block renders, which is what
    /// makes a damper pressed before a key sustain the note that key sounds.
    ///
    /// A stop or a locate is answered where its release is paid
    /// ([`AudioScheduler::pay_owed_releases`]), which calls each body's
    /// [`PluginCore::silence_pedal_held_voices`]: that kills the voices of a
    /// Grand Boule whose damper or sostenuto is engaged and otherwise leaves
    /// the release to the note-offs already queued. Read there rather than at
    /// the edge precisely because this command reaches a body receiving no
    /// block, so a pedal can move between the two. Pedals keep the positions
    /// the player's foot holds — only Reset All Controllers (CC121, sent by
    /// the renderer's panic) lifts them.
    SendMidiControl(usize, MidiControlEvent),
    /// Write a batch of timeline-addressed notes into a plugin's note store.
    ///
    /// The batch is built control-side and lands whole or not at all: a plugin
    /// with no store, or a batch past the store's free capacity, is refused
    /// and counted rather than stored in part. The box leaves over the
    /// retirement channel, because the audio thread may not free one.
    ScheduleMidiNotes {
        plugin_id: usize,
        notes: Box<[TimedMidiNote]>,
    },
    /// Drop every stored note in the half-open frame window
    /// `from_frame..to_frame`. `0..u64::MAX` clears the plugin's store.
    ClearMidiNotes {
        plugin_id: usize,
        from_frame: u64,
        to_frame: u64,
    },

    // MIDI FX
    /// Add a user MIDI FX, already built control-side
    /// ([`MidiFxKind::build`]), to an effect's fixed-capacity chain.
    ///
    /// The command owns the instance from the push to the apply, on the same
    /// contract as [`GraphCommand::AddPlugin`]: the audio thread installs it
    /// into a reserved slot or retires it — an unknown effect id and a full
    /// chain ([`crate::midi_fx::MIDI_FX_CHAIN_CAPACITY`]) both refuse the
    /// whole command — and never constructs or frees one.
    AddMidiFx(usize, Box<dyn MidiFx>),
    /// Take the instance at one chain slot out of its effect, handing it to
    /// the retirement channel; the slot, not a chain position, is the address
    /// `SetMidiFxParam` and this command share.
    RemoveMidiFx(usize, usize), // effect_id, fx slot
    /// Set one parameter of one chained MIDI FX, addressed without a name:
    /// the name-to-address resolution happened control-side
    /// ([`MidiFxParam::from_name`]), where an unmapped name is refused rather
    /// than ignored on the audio thread after the fact.
    SetMidiFxParam(usize, usize, MidiFxParam, f32),

    // Transport state (global, affects all plugins)
    //
    /// The plugin-transport path's write, and the **owner of tempo and time
    /// signature**: it assigns the whole state, so it is the only command that
    /// may carry them. The graph transport writes playback state through
    /// [`GraphCommand::SetTransportPlayback`] instead, which leaves tempo and
    /// time signature untouched — the two paths drive one live engine and must
    /// not fight over fields only one of them knows.
    SetTransport(TransportState),
    /// The graph transport's write: playback state and song position only.
    ///
    /// Tempo, time signature and their derived beat position belong to the
    /// plugin-transport path ([`GraphCommand::SetTransport`]); this command
    /// merges into the live transport rather than assigning it, so a graph
    /// batch that starts playback can never reset a 174 BPM session to the
    /// 120 BPM engine default. The beat position is re-derived from the
    /// retained tempo so plugins keep a consistent (seconds, beats) pair.
    SetTransportPlayback {
        is_playing: bool,
        song_pos_seconds: f64,
    },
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
    SetTransportMaps(Box<TransportMaps>),
    /// Install one rate-bound map and its physical and authored loop together.
    InstallTransportMaps {
        maps: Box<TransportMaps>,
        region: LoopRegion,
        authored_loop: Option<AuthoredLoopBounds>,
        mode: LoopInstallMode,
    },
    /// State the loop region and whether the transport honours it.
    ///
    /// Fixed-size and `Copy`, so it crosses the ring like any other scalar
    /// command. The engine closes the seam itself, inside the callback that
    /// reaches it, because only the thread that owns the playhead knows which
    /// frame the region ends on.
    SetLoopRegion(LoopRegion),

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
    SetMonitorShadow(bool),

    /// Fence announcing that the next `commands` elements on the ring are one
    /// atomically published batch.
    ///
    /// rtrb publishes per element, so without a fence a callback's drain can
    /// observe a prefix of a batch — one block rendering a new strip at its
    /// parameter defaults because its frame-0 state write had not crossed
    /// yet. The drain defers a fenced batch whole until every announced
    /// command is visible and the retirement ring can absorb the batch's
    /// worst case, then applies it between two rendered blocks
    /// ([`AudioScheduler::update_graph`]).
    BeginBatch {
        commands: usize,
    },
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
    /// hands the track back to the retirement channel untouched.
    AddTrack(Box<TimelineTrack>),
    /// Remove a track and retire it with every clip it owns. Its device-chain
    /// effects survive as detached — they process nothing until they are
    /// placed again or removed, rather than falling back onto the master mix.
    RemoveTrack(usize),
    SetTrackOutput(usize, RouteTarget),
    SetDetectorRoute(Option<DetectorRoute>),
    SetClapAuxReturns(ClapAuxReturnRoutes),
    /// Include the native capture feed at this track's input.
    SetTrackInputMonitoring(usize, bool),
    ReleaseTrackInputCarrier(usize),
    /// Close or open the post-fader mute gate.
    SetTrackMute(usize, bool),
    /// Bypass the project-wide pan law for a single track (stays at -3 dB).
    SetTrackPanLawBypass(usize, bool),
    /// Close or open the pre-fader solo gate — the gate that silences the
    /// tracks the engineer is *not* soloing. Separate from the mute because it
    /// acts at a different point of the strip and for a different reason; see
    /// [`crate::timeline::TimelineTrack`].
    SetTrackSoloGate(usize, bool),
    SetTrackDirectOutputMute(usize, bool),
    SetTrackSolo(usize, bool),
    SetTrackSoloSafe(usize, bool),
    SetTrackVca(usize, Option<usize>),
    /// Splice an effect into a track's device chain at `index`, clamped to the
    /// chain's length. The effect itself is added by `AddEffect`/`AddPlugin`;
    /// this is the ordering and the splice point.
    ///
    /// `hold` is the line that holds a generator back to the depth of the
    /// strip's input — `Some` exactly for a `Generator` entry, built on the
    /// control thread by [`ChainEntry::input_hold`] because the audio thread
    /// may neither build one nor free one. The entry and its line
    /// travel together, so no caller can splice an instrument onto a group
    /// without the line that aligns it. A line this splice displaces, and one
    /// a refused splice never installs, leave over the retirement channel.
    InsertTrackDevice {
        track_id: usize,
        entry: ChainEntry,
        index: usize,
        hold: Option<Box<CompensationDelay>>,
    },
    /// Take an effect out of a track's chain. The effect stays registered and
    /// returns to its home placement — the master insert chain for an effect
    /// body, and detached for an instrument body and for a hosted plugin: an
    /// instrument runs nowhere until a chain takes it again, because the
    /// master chain runs effects only, and a hosted plugin's lifetime belongs
    /// to the load that registered it and must not land on the whole mix
    /// because the user took it off one track.
    RemoveTrackDevice {
        track_id: usize,
        effect_id: usize,
    },
    /// Take an effect out of a track's chain and retire it in the same drain
    /// step.
    ///
    /// The graph transport's remove: a `RemoveTrackDevice` followed by a
    /// separate retirement would return the effect to the master chain for
    /// any block a callback rendered between the two commands, running a
    /// deleted strip device over the whole mix. This variant removes and
    /// retires atomically, so a graph-owned effect is never observable on the
    /// master chain. The retirement crosses the retirement channel exactly as
    /// `RemovePlugin`'s does — the final drop stays off the callback thread.
    RemoveTrackDeviceRetired {
        track_id: usize,
        effect_id: usize,
    },
    /// Splice an effect into a *bus's* device chain, on the same contract as
    /// [`GraphCommand::InsertTrackDevice`], `hold` included: a bus hosts an
    /// instrument on the same terms a track does. A send bus that cannot host
    /// a reverb is not a send bus.
    InsertBusDevice {
        bus_id: usize,
        entry: ChainEntry,
        index: usize,
        hold: Option<Box<CompensationDelay>>,
    },
    /// Take an effect out of a bus's chain, on the same contract as
    /// [`GraphCommand::RemoveTrackDevice`]: the effect stays registered and
    /// returns to its home placement.
    RemoveBusDevice {
        bus_id: usize,
        effect_id: usize,
    },
    /// Take an effect out of a bus's chain and retire it in the same drain
    /// step, on the same contract as
    /// [`GraphCommand::RemoveTrackDeviceRetired`].
    RemoveBusDeviceRetired {
        bus_id: usize,
        effect_id: usize,
    },
    /// Add a send from a track to a bus at the given tap. A pre-fader send
    /// taps ahead of the fader and the mute; a post-fader send taps after the
    /// panner.
    ///
    /// `delay` is the send's own plugin delay compensation, built on the
    /// control thread on the same contract as every other owning payload here.
    /// A refused send hands it straight back to the retirement channel.
    AddSend {
        track_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    },
    SetSendSoloGate {
        track_id: usize,
        bus_id: usize,
        gated: bool,
        settled: bool,
    },
    RemoveSend {
        track_id: usize,
        bus_id: usize,
    },
    /// Add a send from the bus `source_bus_id` into the bus `bus_id`, on the
    /// contract [`GraphCommand::AddSend`] gives a track's: the same taps, the
    /// same owned compensation delay, and the same cycle refusal.
    AddBusSend {
        source_bus_id: usize,
        bus_id: usize,
        tap: SendTap,
        level: f32,
        delay: Box<CompensationDelay>,
    },
    SetBusSendSoloGate {
        source_bus_id: usize,
        bus_id: usize,
        gated: bool,
        settled: bool,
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
    /// [`GraphCommand::SetTrackSoloGate`]. See
    /// [`crate::timeline::TimelineBus`].
    SetBusSoloGate(usize, bool),
    SetBusDirectOutputMute(usize, bool),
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
    /// material moves, so restoring the placement restores the edit.
    SetClipPlacement(usize, usize, ClipPlacement),
    /// Re-state a clip's level, its fades and its rate. Non-destructive in the
    /// same way `SetClipPlacement` is.
    SetClipPlayback(usize, usize, ClipPlayback),

    // Timeline transport and automation
    /// Place the playhead at an absolute timeline frame. The playhead advances
    /// by the block size while the transport is playing and stands still while
    /// it is not, so clips and stamped parameter changes are addressed in
    /// frames rather than in callbacks.
    ///
    /// A locate also drops the automation the locate made stale; see
    /// [`crate::timeline::TimelineGraph::seek`] for what the control thread
    /// then owns.
    SeekFrames(u64),
    /// A change to a mixer parameter, and how it joins whatever that parameter
    /// already has queued. Every stamp is an absolute timeline frame, so a
    /// change lands on the frame it names whichever block carries the command.
    AutomateParam {
        target: AutomationTarget,
        write: AutomationWrite,
    },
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
    SetMasterGain {
        value: f32,
        smoothing: f32,
    },
    /// Set the project-wide pan law applied across tracks and buses.
    ///
    /// `smoothing` is the optional one-pole exponential time constant in
    /// seconds (`None` snaps immediately; live UI switches use `Some(0.005)`).
    SetPanLaw {
        pan_law: PanLaw,
        smoothing: Option<f32>,
    },
    /// A time-stamped change to a device parameter — a built-in's, addressed
    /// without a name, or a hosted plugin's, addressed by the plugin's own id
    /// ([`DeviceParamTarget`]) — so consuming the command frees nothing on the
    /// audio thread.
    ///
    /// Unlike [`GraphCommand::AutomateParam`] this applies at the block
    /// boundary rather than at a sample offset: a device owns its own
    /// parameter smoothing, and neither a built-in nor a hosted plugin's
    /// queue exposes a sample-addressed set.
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

    HostedParameterTouch {
        effect_id: usize,
        request: TouchRequest,
        receipt: Arc<TouchReceipt>,
    },

    /// Put a registered plugin on the engine's native input bus, so the
    /// render callback hands it every chunk the capture ring serves
    /// ([`AudioScheduler::deliver_capture`]).
    ///
    /// The id need not name a live effect yet: a batch may carry this and the
    /// registration that creates the plugin in either order, and delivery
    /// resolves the id every callback. A full bus or an id already on it is
    /// refused and counted, on the same last-line contract as every other
    /// callback-side capacity refusal.
    RegisterCaptureConsumer(usize),
    /// Take a plugin off the input bus. An id the bus does not hold is a
    /// no-op, so an unregister that races the plugin's own removal is not an
    /// error.
    UnregisterCaptureConsumer(usize),
}

/// Everything the audio thread gives up for reclamation off the callback.
///
/// Public only because [`GraphCommand::SwapCommandChannel`] carries a
/// `Producer` of these across the public command vocabulary; the fields and
/// constructors stay crate-private.
pub struct RetiredGraphObjects {
    pub(in crate::scheduler) hosted_touch_receipt: Option<Arc<TouchReceipt>>,
    pub(in crate::scheduler) grinder_update: Option<Box<GrinderModelUpdate>>,
    pub(in crate::scheduler) grinder_model: Option<NativePreparedNam>,
    pub(in crate::scheduler) effect: Option<ActiveEffect>,
    pub(in crate::scheduler) midi_fx: Option<Box<dyn MidiFx>>,
    /// A track, bus, or clip the graph gave up. Each owns sample buffers, so
    /// dropping one on the callback is exactly the free the audio thread may not perform.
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
            hosted_touch_receipt: None,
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

    pub(in crate::scheduler) fn hosted_touch(receipt: Arc<TouchReceipt>) -> Self {
        let mut retired = Self::removed(None, None);
        retired.hosted_touch_receipt = Some(receipt);
        retired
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
            hosted_touch_receipt: pending.hosted_touch_receipt.take(),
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
