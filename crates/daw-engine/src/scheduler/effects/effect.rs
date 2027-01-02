//! The scheduler-held effect slot and the per-slot MIDI helpers that stand on it.

use crate::midi::live_controllers::LiveControllers;
use crate::midi::note_store::MidiNoteStore;
use crate::midi::note_store::NoteAddressSet;
use crate::midi::stored_pedals::StoredPedals;
use crate::midi_fx::MidiEventBuffer;
use crate::midi_fx::MidiFxChain;
use crate::midi_fx::ProbabilityEvaluator;
use crate::pdc::CompensationDelay;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::devices::resting::EffectRestGate;
use crate::timeline::DeviceParamQueue;

/// Where in the graph an effect is processed.
///
/// An effect is registered by id and placed separately, so the two lifetimes
/// stay independent: a track can be torn down without unloading the plugins
/// that were on it, and a plugin can be moved between chains without being
/// reloaded.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(in crate::scheduler) enum EffectPlacement {
    /// No track claims it, so it runs on the master insert chain over the
    /// engine's stereo pair — the crate's behaviour before the timeline
    /// existed, and where an engine-owned effect returns when it leaves a
    /// strip. It is not where *every* effect returns: an effect returns to its
    /// own home, and a hosted plugin's home is `Detached`.
    MasterChain,
    /// A member of the named track's device chain, processed with that track's
    /// signal instead.
    Track(usize),
    /// A member of the named bus's device chain, processed with the bus's
    /// summed signal. A bus insert is placed exactly like a track insert: the
    /// two differ only in which strip's signal reaches it.
    Bus(usize),
    /// A member of a track or bus that has been removed. It processes nothing
    /// until it is placed again or removed: silently falling back onto the
    /// master chain would put a deleted strip's device on the whole mix.
    Detached,
}

/// Which of a device's held keys a release lifts.
///
/// A stop and a locate leave every frame the graph was sounding over behind,
/// so both sets go: the stored note-off nothing will render, and the live key
/// that never had one. A loop wrap leaves only the arrangement's own frames
/// behind, so it lifts the stored keys alone.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(in crate::scheduler) enum ReleaseScope {
    /// The notes this device's store sounded.
    Stored,
    /// Those, and the keys a player is holding live.
    All,
}

pub(in crate::scheduler) struct ActiveEffect {
    pub(in crate::scheduler) id: usize,
    pub(in crate::scheduler) instance: PluginCore,
    pub(in crate::scheduler) bypassed: bool,
    /// Fixed pre-FX gate. Inline ownership avoids callback-time registration/allocation.
    pub(in crate::scheduler) probability_evaluator: ProbabilityEvaluator,
    /// The user's MIDI FX chain. An inline fixed-capacity slot table, so
    /// installing or taking an instance neither allocates nor frees on the
    /// audio thread; the instances themselves are built on the control thread
    /// and cross the ring already boxed. See
    /// [`crate::midi_fx::MIDI_FX_CHAIN_CAPACITY`] for the capacity contract.
    pub(in crate::scheduler) midi_fx: MidiFxChain,
    /// Pending MIDI events for this block (drained each process_block call).
    pub(in crate::scheduler) pending_midi: MidiEventBuffer,
    /// How many events `pending_midi` held when the drain ended: the live
    /// messages, owed payments and edge lifts queued ahead of the render. A
    /// transport edge decided the player's claim from them, so the render's
    /// stored pushes never shed a pedal press among them
    /// ([`push_sparing_pedal_presses`]). Zero once the queue is delivered or
    /// discarded.
    pub(in crate::scheduler) spared_midi_prefix: usize,
    /// The timeline-addressed notes this instrument plays from, or `None` for
    /// a device that is not one.
    ///
    /// Built control-side and carried in by the command that registered the
    /// device ([`GraphCommand::AddHostedPlugin`],
    /// [`GraphCommand::AddPlugin`]), because the audio thread may neither
    /// allocate one nor free one. Unlike `pending_midi`, which is
    /// this block's delivery and is emptied by it, the store outlives every
    /// block: delivery reads from it and leaves it alone, so a loop pass
    /// sounds the same note again and a locate away from it sounds nothing.
    pub(in crate::scheduler) midi_notes: Option<Box<MidiNoteStore>>,
    /// Which of the store's notes this device is currently holding down.
    ///
    /// Written by delivery and emptied by [`Self::release_sounding_notes`].
    /// Empty for every device that carries no store, because only delivery
    /// from one ever sets a bit.
    pub(in crate::scheduler) sounding: NoteAddressSet,
    /// Which keys a player is holding down live on this device.
    ///
    /// Written by [`Self::enqueue_midi`] and emptied by the same release, but
    /// kept apart from `sounding` because the triggers differ: a live note has
    /// no scheduled note-off for a loop seam to strand, so the wrap leaves it
    /// down and only a stop, a locate or the player's own release lifts it. A
    /// device carrying no store can hold a bit here, because the live path
    /// addresses any registered device rather than only the ones a store was
    /// registered for.
    pub(in crate::scheduler) live_sounding: NoteAddressSet,
    /// Sounding notes whose scheduled note-off a clear took out of the store
    /// during the drain now applying, awaiting settlement.
    ///
    /// A candidate, not a decision. A producer rewriting a bar clears it and
    /// schedules the replacement in one drain, so the clear alone cannot tell
    /// a release that was deleted from one that only moved — see
    /// [`Self::settle_stripped_note_offs`], which answers that against the
    /// store the whole drain left behind.
    pub(in crate::scheduler) stripped: NoteAddressSet,
    /// The keys this device owes releases for, at the head of the first block
    /// it is actually handed.
    ///
    /// One record carries every release trigger at once, because the triggers
    /// share one answer. A stop, a locate, an un-bypass and a re-placement all
    /// strand sounding notes whose note-off nothing is going to render, and
    /// each of them records the keys this device held instead of spending the
    /// note-offs straight away; [`AudioScheduler::pay_owed_releases`] pays the
    /// record at the end of the first drain the device comes out of holding a
    /// placement a block can reach. Paying at the trigger instead would push
    /// note-offs into `pending_midi` that a later command in the same drain
    /// can still take the device away from — the bypassed arms discard
    /// `pending_midi` unread, and sounding bits drained at the trigger could
    /// never re-owe the lost note-offs, so the key would stay held for the
    /// life of the device. The record is a snapshot rather than the live sets
    /// for the same reason read the other way: a live key pressed after the
    /// trigger in the same drain is not swept out with the notes the trigger
    /// found sounding. A device handed no block keeps record and bits alike,
    /// which is why the two travel together everywhere a release is owed.
    pub(in crate::scheduler) owed_releases: Option<NoteAddressSet>,
    /// Whether a stop or a locate is what this record is owed for.
    ///
    /// The kill a pedalled body needs cannot be decided where the record is
    /// made. A pedal is a state write that lands on a body receiving no block,
    /// so the foot can move between the edge and the payment — bypass a
    /// sounding body, stop, press the damper, un-bypass — and a kill-or-owe
    /// choice made at the edge would then pay note-offs into a damper that
    /// routes them to `release_key`, leaving the strings ringing under a
    /// stopped transport. This marks the trigger instead, and
    /// [`AudioScheduler::pay_owed_releases`] asks the instance about its
    /// pedals where the note-offs are actually spent.
    ///
    /// An un-bypass on its own never sets it ([`AudioScheduler::owe_releases_on_resume`]):
    /// a resumed body that is not answering a transport edge pays its releases
    /// and a held damper sustains them, exactly as a real piano's would.
    ///
    /// Cleared by [`Self::forget_sounding`] and by a payment that spends the
    /// whole record. A partial payment keeps it, because the keys the full
    /// buffer refused are still owed for that same edge.
    pub(in crate::scheduler) owed_by_transport_edge: bool,
    /// The pedals this device's store has pressed, and the lifts a stop or a
    /// locate owes them ([`StoredPedals`]).
    pub(in crate::scheduler) stored_pedals: StoredPedals,
    /// The latest live controller and pressure values this device's
    /// instrument is owed ([`LiveControllers`]).
    pub(in crate::scheduler) live_controllers: LiveControllers,
    /// Chases this drain banked for the device, flushed behind the drain's
    /// owed releases by [`AudioScheduler::flush_chase_banks`]. Per device, so
    /// one device's burst never crowds out another's, and inline like
    /// `pending_midi`, so a swap-remove moves it with the device.
    pub(in crate::scheduler) deferred_chases: MidiEventBuffer,
    /// Frames of latency this device declares, as its host last read them.
    ///
    /// The figure the graph's compensation is computed from, kept exactly as
    /// declared: a device reporting more than the compensation ceiling is
    /// clamped where a delay is aimed, never where the claim is recorded, so
    /// the claim stays visible to whoever has to act on it.
    pub(in crate::scheduler) latency_frames: usize,
    /// This device's own dry delay, run in its place while it is bypassed.
    ///
    /// Bypass keeps latency (Cubase and Reaper both do this), so A/B-ing a
    /// bypass never shifts the strip's alignment against the rest of the mix,
    /// and this line is what holds the route at the declared depth while the
    /// device itself is out of the signal. `None` for a device that has never
    /// declared a latency — most built-ins, and a hosted plugin before its host
    /// publishes a figure. Built on the control thread and carried in by
    /// [`GraphCommand::SetEffectLatency`].
    ///
    /// `None` for a body the engine reads its own figure off as well, a
    /// Bacteria included: that figure follows the bypass
    /// ([`Self::refresh_declared_latency`]), so on the one pass a line is read
    /// the body declares 0 and the pass hands the block on untouched. There is
    /// nothing for a line to hold there, and nothing here to re-aim when the
    /// figure moves.
    pub(in crate::scheduler) dry_delay: Option<Box<CompensationDelay>>,
    /// This device's hold on the depth of its strip's input, run over its
    /// output before that output joins the chain signal.
    ///
    /// `None` for an effect, which transforms a signal that reached it already
    /// aligned. A generator produces its material on the strip instead, at
    /// zero, so it meets what is routed in exactly the way the strip's own
    /// clips do — held back by that input's depth. Built on the control thread
    /// and carried in by the splice that placed the device
    /// ([`ChainEntry::input_hold`]).
    pub(in crate::scheduler) input_hold: Option<Box<CompensationDelay>>,
    pub(in crate::scheduler) placement: EffectPlacement,
    /// Where a strip returns this effect when it releases it.
    ///
    /// The master chain is home for everything the engine itself owns end to
    /// end, which is the crate's behaviour before the timeline existed. An
    /// engine-owned hosted plugin is not one of those: its lifetime belongs to
    /// the load that registered it, and the strip that borrowed it must be able
    /// to give it back without putting a plugin the user took off one track
    /// onto the whole mix.
    pub(in crate::scheduler) home: EffectPlacement,
    /// Time-stamped parameter changes waiting for the playhead. Fixed
    /// capacity and held inline, so queuing one neither allocates nor is
    /// freed on the audio thread.
    pub(in crate::scheduler) pending_params: DeviceParamQueue,
    /// Per-slot holdover gate for `QuietHoldover` devices.
    pub(in crate::scheduler) rest_gate: EffectRestGate,
}
/// Every note a note-off the store still holds would release, were the
/// playhead to run on from `from_frame`.
///
/// The first entry a note has from that frame on is the one that decides it: a
/// note-off covers the note, and a note-on does not. A note-on standing
/// between the playhead and the next note-off of that key means the note-off
/// belongs to the later note the store presses there, not to the one sounding
/// now — so the sounding note is owed its release, and the later pair is left
/// whole to sound as its producer wrote it.
///
/// One pass over the entries from that frame on, into two sets the same shape
/// as the sounding bits: sixteen channels of a hundred and twenty-eight bits,
/// stack-local and fixed, so building them allocates nothing on the callback.
/// The store is frame-ordered, so the entries at or past a frame are its tail
/// in the order the playhead would meet them.
pub(in crate::scheduler) fn scheduled_note_offs_from(
    store: &MidiNoteStore,
    from_frame: u64,
) -> NoteAddressSet {
    let entries = store.entries();
    let first = entries.partition_point(|entry| entry.at_frame < from_frame);
    let mut decided = NoteAddressSet::default();
    let mut covered = NoteAddressSet::default();
    for entry in &entries[first..] {
        let event = &entry.event;
        if !event.is_note() || decided.is_held(event.channel, event.note) {
            continue;
        }
        decided.hold(event.channel, event.note);
        if !event.is_note_on {
            covered.hold(event.channel, event.note);
        }
    }
    covered
}

/// The offset a span's first frame takes in the block a device at `placement`
/// is handed. A chain device is handed each span on its own, so its stamps run
/// from the span's head; a master insert drains once per callback over the
/// whole buffer, so its stamps run from the callback's, where the span begins
/// at `span_offset`. Stamping a master insert from the span would put every
/// delivery after a loop seam a seam's worth early.
pub(in crate::scheduler) fn stamp_base_for(placement: EffectPlacement, span_offset: usize) -> u32 {
    match placement {
        EffectPlacement::MasterChain => span_offset as u32,
        _ => 0,
    }
}

/// The note-off that ends a note a store sounded, supplied by the engine
/// rather than read from the store.
///
/// Velocity zero is the release a MIDI source sends for a key let go without
/// pressure. The probability cutoff passes: the gate decides whether a note
/// sounds, and a release owed for a note that already did must never be rolled
/// away, or the instrument holds that key for good. Delivery hands a stored
/// note-off over on those same terms, for that same reason.
pub(in crate::scheduler) fn release_note(
    channel: i16,
    note: u8,
    frame_offset: u32,
) -> MidiNoteEvent {
    MidiNoteEvent {
        note,
        velocity: 0,
        channel,
        is_note_on: false,
        frame_offset,
        probability_cutoff: crate::midi_fx::PROBABILITY_CUTOFF_RANGE,
        project_probability_seed: 0,
        clip_id_hash: 0,
        event_id_hash: 0,
        absolute_occurrence_index: 0,
        // A release addresses a key; nothing about it selects a sound.
        articulation_id: None,
        message: MidiChannelMessage::Note,
        voice_id: None,
    }
}
