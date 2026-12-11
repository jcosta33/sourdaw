//! Every sequence, up to [`MAX_DEPTH`] steps, of what the player, stored
//! playback, the device's door, a bypass, a full buffer and the transport can
//! do to one channel's sustain pedal and wheel, run through the ledger exactly
//! as the scheduler calls it, and checked against a reference model.
//!
//! The alphabet holds the player's presses (full and half), lifts (delivered
//! and refused at the door), bends, Reset All Controllers and All Notes Off;
//! stored presses (full and half), lifts and loop wraps; a refusal, a full
//! buffer's shed at the head of the block (`shed-next`) and a flood of stored
//! keys the render pushes after the drain-end edges (`shed-late`, which must
//! not shed a press the drain queued), a bypass's discard, a delivery and the
//! transport's stop or locate. Three finishes follow each sequence: a clean run to a stop, the
//! player's own release, and a stored press brought to an edge. A claim the
//! ledger credits wrongly shows only there. That one keeps the sequence's
//! armed refusal or shed.
//!
//! The alphabet is one channel and the sustain pedal only: widening it would
//! multiply the depth-5 runtime (about 50 s in debug) past what a unit run can
//! carry. What it cannot see is held by point tests: that a press of another
//! channel or another pedal (66, 67) is no press of the player's
//! (`a_press_of_the_same_pedal_on_another_channel_is_not_the_players_press`,
//! `a_press_of_another_pedal_on_the_same_channel_is_not_the_players_press` and
//! `a_held_half_press_of_the_pedal_is_not_the_players_press` in
//! `stored_pedals`), that channels settle apart
//! (`a_reset_on_one_channel_ends_the_players_claim_there_and_leaves_channel_0s`,
//! `a_debt_answered_on_one_channel_leaves_another_channels_lift_owed`), and
//! the scheduler's call order, such as which seam sees a device's drain-end
//! queue, by the `channel_messages` scheduler tests.
//!
//! The model is read off the contract in `crates/daw-engine/AGENTS.md` (the
//! stored-pedal and shedding bullets), never off the ledger's bitfields. It
//! plays each block in musical order: the player's moves at its head, then a
//! stop's or a locate's edge, then the stored events in render order with any
//! loop seam's edge between them. Whenever the ledger chose to pay, the
//! instrument's pedal must be where that order puts it at every seam and at
//! the end of every block:
//!
//! - the player's wheel is the last live bend they sent, whatever became of
//!   it, and Reset All Controllers centres it;
//! - the player's claim on the pedal is set by a live press the instrument
//!   received, whatever its value, and ended by any live lift or Reset All
//!   Controllers, whatever became of it, and by an All Notes Off the device
//!   took;
//! - the stored lane is down after a stored press the instrument received and
//!   up after any lift of the pedal or Reset All Controllers it received,
//!   whoever sent it: the player, an owed payment, stored playback or an
//!   edge;
//! - an edge lifts the lane where it sits if the lane is down there: with no
//!   room in a buffer of held events the lift stays owed for the next block,
//!   and under the player's claim it is settled without a lift;
//! - the instrument's pedal is the last of those writes: a lift a refusal or
//!   a discard owed lands with the block, a delivered live press puts the
//!   pedal down again, and All Notes Off leaves it where it is.
//!
//! The harness calls the ledger in the scheduler's order: the `SendMidiNote`
//! arm pays owed live releases and then queues or refuses the message; a
//! bypass discards the queue unread; the drain's end pays owed live releases
//! and then the owed edge lifts; the render pushes stored events and tracks
//! each one it queued, and a loop seam owes and pays the edge lifts between
//! the events before it and after it; the device is handed the block after
//! MIDI FX, and the ledger confirms it. Every push goes through the real
//! block buffer and the real shedding rule.

use super::{centred_bend, StoredPedals, WheelRelease};
use crate::midi::channel_message_shedding::{
    is_sheddable, push_keeping_held_events, push_sparing_pedal_presses,
};
use crate::midi_fx::MidiEventBuffer;
use crate::plugin_slot::{MidiChannelMessage, MidiNoteEvent};

const MAX_DEPTH: usize = 5;
const CHANNEL: i16 = 0;
const SUSTAIN: u8 = 64;
const RESET_ALL_CONTROLLERS: u8 = 121;
const ALL_NOTES_OFF: u8 = 123;
const LIVE_PRESS: u8 = 127;
/// A sustain half-press: a held event the buffer never sheds.
const LIVE_HALF_PRESS: u8 = 30;
const STORED_PRESS: u8 = 100;
/// A stored sustain half-press: a held event the buffer never sheds.
const STORED_HALF_PRESS: u8 = 30;
const BENT: u16 = 12_000;
const CENTRE: u16 = 8_192;
/// Live messages and payments one block can queue before it is delivered.
const QUEUE_CAPACITY: usize = 32;
/// Stored events and loop seams one block can render.
const RENDER_CAPACITY: usize = 16;
/// Live pedal moves one block can carry.
const MOVES_CAPACITY: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Token {
    LivePress,
    LiveHalfPress,
    LiveLift,
    RefusedLiveLift,
    StoredPress,
    StoredHalfPress,
    StoredLift,
    LiveBendOff,
    LiveBendCentre,
    LiveResetAllControllers,
    LiveAllNotesOff,
    ReleaseLiveHolds,
    RefuseNext,
    ShedNext,
    ShedLate,
    Discard,
    Deliver,
    Wrap,
    Stop,
    Locate,
}

/// Every token but `Stop`: the harness answers a stop and a locate alike
/// (both owe the stored pedals' lifts, `owe_all_releases`), so `Stop` would
/// repeat `Locate`'s subtree. The finishes stop.
const ALPHABET: [Token; 19] = [
    Token::LivePress,
    Token::LiveHalfPress,
    Token::LiveLift,
    Token::RefusedLiveLift,
    Token::StoredPress,
    Token::StoredHalfPress,
    Token::StoredLift,
    Token::LiveBendOff,
    Token::LiveBendCentre,
    Token::LiveResetAllControllers,
    Token::LiveAllNotesOff,
    Token::ReleaseLiveHolds,
    Token::RefuseNext,
    Token::ShedNext,
    Token::ShedLate,
    Token::Discard,
    Token::Deliver,
    Token::Wrap,
    Token::Locate,
];

impl Token {
    fn name(self) -> &'static str {
        match self {
            Self::LivePress => "live-press",
            Self::LiveHalfPress => "live-half-press",
            Self::LiveLift => "live-lift",
            Self::RefusedLiveLift => "refused-live-lift",
            Self::StoredPress => "stored-press",
            Self::StoredHalfPress => "stored-half-press",
            Self::StoredLift => "stored-lift",
            Self::LiveBendOff => "live-bend-12000",
            Self::LiveBendCentre => "live-bend-8192",
            Self::LiveResetAllControllers => "live-cc121",
            Self::LiveAllNotesOff => "live-cc123",
            Self::ReleaseLiveHolds => "release-live-holds",
            Self::RefuseNext => "refuse-next",
            Self::ShedNext => "shed-next",
            Self::ShedLate => "shed-late",
            Self::Discard => "discard",
            Self::Deliver => "deliver",
            Self::Wrap => "wrap",
            Self::Stop => "stop",
            Self::Locate => "locate",
        }
    }
}

/// Items appended to a fixed list, in order, without allocating.
#[derive(Clone, Copy)]
struct List<T: Copy, const N: usize> {
    items: [T; N],
    len: usize,
}

impl<T: Copy, const N: usize> List<T, N> {
    fn new(fill: T) -> Self {
        Self {
            items: [fill; N],
            len: 0,
        }
    }

    fn push(&mut self, item: T) -> bool {
        assert!(self.len < N, "the harness list outgrew its {N} slots");
        self.items[self.len] = item;
        self.len += 1;
        true
    }

    fn as_slice(&self) -> &[T] {
        &self.items[..self.len]
    }

    fn clear(&mut self) {
        self.len = 0;
    }
}

/// What the next render pushes: a stored event, or the loop seam.
#[derive(Clone, Copy)]
enum Rendered {
    Event(MidiNoteEvent),
    Seam,
}

/// A sustain pedal and a 14-bit wheel, moved by the events it is handed in
/// order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Instrument {
    pedal_down: bool,
    wheel: u16,
}

impl Instrument {
    fn receive(&mut self, event: &MidiNoteEvent) {
        match event.message {
            MidiChannelMessage::ControlChange {
                controller: SUSTAIN,
                value,
            } => self.pedal_down = value > 0,
            MidiChannelMessage::ControlChange {
                controller: RESET_ALL_CONTROLLERS,
                ..
            } => {
                self.pedal_down = false;
                self.wheel = CENTRE;
            }
            MidiChannelMessage::PitchBend { value } => self.wheel = value,
            _ => {}
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PedalMove {
    Press,
    Lift,
    ResetAllControllers,
    AllNotesOff,
    /// The player's claim let go by a release: a lift where the store does not
    /// hold the pedal, only the claim's end where it does.
    Release,
}

/// One live pedal move of the current block, and whether the device queued
/// it (`id` names the queued event) or refused it at the door.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct LiveMove {
    kind: PedalMove,
    queued: bool,
    id: u32,
}

/// How an edge settled the stored lane.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EdgeSettlement {
    NothingDown,
    Spared,
    Lifted,
    NoRoom,
}

/// Which of the model's edge outcomes the enumeration reached.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Coverage {
    nothing_down: bool,
    spared: bool,
    lifted: bool,
    no_room: bool,
    seams_compared: bool,
}

impl Coverage {
    fn note(&mut self, settlement: EdgeSettlement) {
        match settlement {
            EdgeSettlement::NothingDown => self.nothing_down = true,
            EdgeSettlement::Spared => self.spared = true,
            EdgeSettlement::Lifted => self.lifted = true,
            EdgeSettlement::NoRoom => self.no_room = true,
        }
    }

    fn merge(&mut self, other: Self) {
        self.nothing_down |= other.nothing_down;
        self.spared |= other.spared;
        self.lifted |= other.lifted;
        self.no_room |= other.no_room;
        self.seams_compared |= other.seams_compared;
    }
}

/// What the contract says the instrument ends up with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Reference {
    wheel: u16,
    claim: bool,
    /// An All Notes Off the device took ended the claim earlier in this
    /// block: the pedal is still down under the player's foot, so a release
    /// after it still lifts it.
    claim_ended_by_all_notes_off: bool,
    stored_lane_down: bool,
    edge_owed: bool,
    pedal_down: bool,
    moves: [Option<LiveMove>; MOVES_CAPACITY],
    moves_len: usize,
}

impl Reference {
    fn new() -> Self {
        Self {
            wheel: CENTRE,
            claim: false,
            claim_ended_by_all_notes_off: false,
            stored_lane_down: false,
            edge_owed: false,
            pedal_down: false,
            moves: [None; MOVES_CAPACITY],
            moves_len: 0,
        }
    }

    fn note_move(&mut self, kind: PedalMove, queued: bool, id: u32) {
        assert!(
            self.moves_len < MOVES_CAPACITY,
            "too many moves in one block"
        );
        self.moves[self.moves_len] = Some(LiveMove { kind, queued, id });
        self.moves_len += 1;
    }

    /// A bypass discarded the queue: every move in it is answered as one
    /// refused at the door.
    fn discard_moves(&mut self) {
        for live in self.moves[..self.moves_len].iter_mut().flatten() {
            live.queued = false;
        }
    }

    /// The player's moves at the head of the block, in the order made.
    fn play_live_moves(&mut self, delivered: u64) {
        let moves = self.moves;
        for live in moves[..self.moves_len].iter().flatten().copied() {
            self.apply_live_move(live, delivered);
        }
        self.moves_len = 0;
        self.claim_ended_by_all_notes_off = false;
    }

    fn apply_live_move(&mut self, live: LiveMove, delivered: u64) {
        match live.kind {
            PedalMove::Press => {
                if live.queued && is_delivered(delivered, live.id) {
                    self.claim = true;
                    self.pedal_down = true;
                }
            }
            PedalMove::Lift | PedalMove::ResetAllControllers => {
                self.claim = false;
                self.claim_ended_by_all_notes_off = false;
                self.pedal_down = false;
                self.stored_lane_down = false;
            }
            PedalMove::AllNotesOff => {
                if live.queued {
                    self.claim_ended_by_all_notes_off |= self.claim;
                    self.claim = false;
                }
            }
            PedalMove::Release => {
                if self.claim || self.claim_ended_by_all_notes_off {
                    self.claim = false;
                    self.claim_ended_by_all_notes_off = false;
                    self.pedal_down = self.stored_lane_down;
                }
            }
        }
    }

    /// An edge owed earlier, settled where it sits.
    fn settle_edge(&mut self, room_for_lift: bool) -> Option<EdgeSettlement> {
        if !self.edge_owed {
            return None;
        }
        if !self.stored_lane_down {
            self.edge_owed = false;
            return Some(EdgeSettlement::NothingDown);
        }
        if self.claim {
            self.stored_lane_down = false;
            self.edge_owed = false;
            return Some(EdgeSettlement::Spared);
        }
        if !room_for_lift {
            return Some(EdgeSettlement::NoRoom);
        }
        self.stored_lane_down = false;
        self.pedal_down = false;
        self.edge_owed = false;
        Some(EdgeSettlement::Lifted)
    }

    /// A loop seam: it owes the lane a lift if the lane is down, and settles
    /// it there.
    fn seam(&mut self, room_for_lift: bool) -> Option<EdgeSettlement> {
        self.edge_owed |= self.stored_lane_down;
        self.settle_edge(room_for_lift)
    }

    fn render(&mut self, event: &MidiNoteEvent, delivered: u64) {
        if !is_delivered(delivered, event.event_id_hash) {
            return;
        }
        let down = is_press(event);
        self.stored_lane_down = down;
        self.pedal_down = down;
    }
}

fn is_delivered(delivered: u64, id: u32) -> bool {
    id != 0 && delivered & (1u64 << id) != 0
}

fn is_press(event: &MidiNoteEvent) -> bool {
    matches!(
        event.message,
        MidiChannelMessage::ControlChange {
            controller: SUSTAIN,
            value
        } if value > 0
    )
}

fn sustain(value: u8) -> MidiChannelMessage {
    MidiChannelMessage::ControlChange {
        controller: SUSTAIN,
        value,
    }
}

fn channel_mode(controller: u8) -> MidiChannelMessage {
    MidiChannelMessage::ControlChange {
        controller,
        value: 0,
    }
}

fn key(note: u8) -> MidiNoteEvent {
    let mut event = MidiNoteEvent::channel_message(CHANNEL, MidiChannelMessage::Note);
    event.note = note;
    event.velocity = 100;
    event.is_note_on = true;
    event
}

/// The scheduler's guards around the ledger's payments
/// (`ActiveEffect::pay_owed_live_releases`, `pay_owed_pedal_lifts_at`): no
/// payment runs while nothing is owed.
fn pay_owed_live_releases(pedals: &mut StoredPedals, push: impl FnMut(MidiNoteEvent) -> bool) {
    if pedals.owes_live_releases() {
        pedals.pay_owed_live_releases(push);
    }
}

/// Push through the real rule, which sheds or refuses on a full buffer.
fn push(buffer: &mut MidiEventBuffer, event: MidiNoteEvent) -> bool {
    push_keeping_held_events(buffer, event).pushed
}

/// Append keys 0, 1, 2, ... until the buffer is full, and answer the next one,
/// which no slot is left for.
fn fill_with_keys(buffer: &mut MidiEventBuffer) -> MidiNoteEvent {
    let mut note = 0u8;
    while buffer.len() < buffer.capacity() {
        assert!(buffer.try_push(key(note)), "a buffer with room takes a key");
        note += 1;
    }
    key(note)
}

/// The render's push: as [`push`], but a pedal press among the first `prefix`
/// events, the drain's queue, is never shed for it.
fn push_after_drain(buffer: &mut MidiEventBuffer, event: MidiNoteEvent, prefix: usize) -> bool {
    push_sparing_pedal_presses(buffer, event, prefix).pushed
}

/// Whether a held lift pushed now finds a slot, free or shed.
/// The drain's pedal presses (`prefix` events) are not there to be shed.
fn has_room(buffer: &MidiEventBuffer, prefix: usize) -> bool {
    buffer.len() < buffer.capacity()
        || buffer.iter().enumerate().any(|(index, event)| {
            is_sheddable(event)
                && !(index < prefix
                    && matches!(
                        event.message,
                        MidiChannelMessage::ControlChange {
                            controller: SUSTAIN,
                            ..
                        }
                    ))
        })
}

/// The first place the instrument's pedal parted from the model's.
#[derive(Clone, Copy)]
struct Mismatch {
    at: &'static str,
    instrument_down: bool,
    model_down: bool,
}

impl Mismatch {
    fn describe(self) -> String {
        format!(
            "{}, the instrument's pedal down: {}, the model's: {}",
            self.at, self.instrument_down, self.model_down
        )
    }
}

/// The ledger, the queues it is paid into, the instrument and the model, at
/// one point of a sequence.
#[derive(Clone, Copy)]
struct Run {
    pedals: StoredPedals,
    queued: List<MidiNoteEvent, QUEUE_CAPACITY>,
    rendered: List<Rendered, RENDER_CAPACITY>,
    refuse_next: bool,
    shed_next: bool,
    shed_late: bool,
    next_id: u32,
    /// Whether an edge payment queued a lift for a pedal already up where
    /// it sat: a second lift beside one on its way.
    redundant_edge_lift: bool,
    instrument: Instrument,
    model: Reference,
    mismatch: Option<Mismatch>,
    coverage: Coverage,
}

impl Run {
    fn new() -> Self {
        Self {
            pedals: StoredPedals::default(),
            queued: List::new(key(0)),
            rendered: List::new(Rendered::Seam),
            refuse_next: false,
            shed_next: false,
            shed_late: false,
            next_id: 1,
            redundant_edge_lift: false,
            instrument: Instrument {
                pedal_down: false,
                wheel: CENTRE,
            },
            model: Reference::new(),
            mismatch: None,
            coverage: Coverage::default(),
        }
    }

    /// A message the harness sends, tagged with an id the ledger and the
    /// shedding rule never read, so the model can see whether it arrived.
    fn tagged(&mut self, message: MidiChannelMessage) -> MidiNoteEvent {
        let mut event = MidiNoteEvent::channel_message(CHANNEL, message);
        assert!(
            self.next_id < 64,
            "too many tagged messages for the id mask"
        );
        event.event_id_hash = self.next_id;
        self.next_id += 1;
        event
    }

    fn step(&mut self, token: Token, buffer: &mut MidiEventBuffer) {
        match token {
            Token::LivePress => self.send_pedal_move(PedalMove::Press, sustain(LIVE_PRESS)),
            Token::LiveHalfPress => {
                self.send_pedal_move(PedalMove::Press, sustain(LIVE_HALF_PRESS));
            }
            Token::LiveLift => self.send_pedal_move(PedalMove::Lift, sustain(0)),
            Token::RefusedLiveLift => {
                self.refuse_next = true;
                self.send_pedal_move(PedalMove::Lift, sustain(0));
            }
            Token::StoredPress => self.store(sustain(STORED_PRESS)),
            Token::StoredHalfPress => self.store(sustain(STORED_HALF_PRESS)),
            Token::StoredLift => self.store(sustain(0)),
            Token::LiveBendOff => self.send_bend(BENT),
            Token::LiveBendCentre => self.send_bend(CENTRE),
            Token::LiveResetAllControllers => {
                self.model.wheel = CENTRE;
                self.send_pedal_move(
                    PedalMove::ResetAllControllers,
                    channel_mode(RESET_ALL_CONTROLLERS),
                );
            }
            Token::LiveAllNotesOff => {
                self.send_pedal_move(PedalMove::AllNotesOff, channel_mode(ALL_NOTES_OFF));
            }
            Token::ReleaseLiveHolds => self.release_live_holds(),
            Token::RefuseNext => self.refuse_next = true,
            Token::ShedNext => self.shed_next = true,
            Token::ShedLate => self.shed_late = true,
            Token::Discard => self.discard(),
            Token::Deliver => self.deliver(buffer),
            Token::Wrap => {
                self.rendered.push(Rendered::Seam);
            }
            Token::Stop | Token::Locate => self.transport_edge(),
        }
    }

    fn send_pedal_move(&mut self, kind: PedalMove, message: MidiChannelMessage) {
        let event = self.tagged(message);
        let queued = self.send_live(event);
        self.model.note_move(kind, queued, event.event_id_hash);
    }

    /// The scheduler's `release_live_holds` on this channel and the sustain
    /// pedal and the wheel: what the ledger answers is sent as the player's
    /// own message. The model reads the release off the contract alone: it
    /// ends the player's claim, lifts the instrument unless the store holds
    /// the pedal too, and recentres the wheel.
    fn release_live_holds(&mut self) {
        let lift = self.pedals.release_pedal(CHANNEL, 0);
        let mut event = self.tagged(sustain(0));
        let queued = lift.is_none_or(|_| self.send_live(event));
        if lift.is_none() {
            event.event_id_hash = 0;
        }
        self.model
            .note_move(PedalMove::Release, queued, event.event_id_hash);
        if self.pedals.release_wheel(CHANNEL) == WheelRelease::Recentre {
            self.send_live(centred_bend(CHANNEL));
        }
        self.model.wheel = CENTRE;
    }

    fn send_bend(&mut self, value: u16) {
        let event = self.tagged(MidiChannelMessage::PitchBend { value });
        self.send_live(event);
        self.model.wheel = value;
    }

    /// The scheduler's `SendMidiNote` arm: the owed live releases go ahead of
    /// the message, which the device then queues or refuses at the door. A
    /// refusal at the door finds no room for the payment ahead of it either,
    /// as a bypassed device or a buffer full of held events gives none.
    fn send_live(&mut self, event: MidiNoteEvent) -> bool {
        if std::mem::take(&mut self.refuse_next) {
            self.pedals.refuse_live(&event);
            return false;
        }
        let queued = &mut self.queued;
        pay_owed_live_releases(&mut self.pedals, |release| queued.push(release));
        self.queued.push(event);
        self.pedals.queue_live(&event);
        true
    }

    /// A bypass discards the queue unread (`discard_pending_midi`).
    fn discard(&mut self) {
        self.queued.clear();
        self.pedals.forget_queued_live();
        self.model.discard_moves();
    }

    /// A stored event the next render pushes, as the store hands it on.
    fn store(&mut self, message: MidiChannelMessage) {
        let event = self.tagged(message);
        self.rendered.push(Rendered::Event(event));
    }

    /// Stop and locate both owe the stored pedals' lifts (`owe_all_releases`).
    fn transport_edge(&mut self) {
        self.pedals.owe_lifts();
        self.model.edge_owed |= self.model.stored_lane_down;
    }

    /// The owed edge lifts paid where the edge sits, stamped `frame_offset`
    /// so the instrument can be read there. Each must lift a pedal that is
    /// down where it is queued, by what the instrument had at the block's
    /// start and the queue so far. A lift paid in the render (`prefix` is the
    /// drain's queue) spares the drain's pedal presses as every render push
    /// does; one paid at the drain's end passes 0.
    fn pay_edges(&mut self, buffer: &mut MidiEventBuffer, frame_offset: u32, prefix: usize) {
        if !self.pedals.owes_lifts() {
            return;
        }
        let block_start_down = self.instrument.pedal_down;
        let redundant = &mut self.redundant_edge_lift;
        self.pedals.pay_owed(buffer, |buffer, mut lift| {
            let mut queued_to = Instrument {
                pedal_down: block_start_down,
                wheel: CENTRE,
            };
            buffer.iter().for_each(|event| queued_to.receive(event));
            *redundant |= !queued_to.pedal_down;
            lift.frame_offset = frame_offset;
            push_after_drain(buffer, lift, prefix)
        });
    }

    /// One callback for the device: what the drain queued, then a flood if
    /// one is armed, the drain's end payments, the render's stored pushes
    /// with each loop seam's edge between them, and the block handed to the
    /// instrument and confirmed to the ledger. Events before the first seam
    /// are stamped 0, seam `k`'s lifts `2k + 1` and the events after it
    /// `2k + 2`, so the instrument can be read at each seam.
    fn deliver(&mut self, buffer: &mut MidiEventBuffer) {
        buffer.clear();
        for event in self.queued.as_slice() {
            assert!(push(buffer, *event), "the drain's queue fits the buffer");
        }
        if std::mem::take(&mut self.shed_next) {
            self.flood(buffer);
        }
        pay_owed_live_releases(&mut self.pedals, |release| push(buffer, release));
        let drain_room = has_room(buffer, 0);
        self.pay_edges(buffer, 0, 0);
        let drain_queue = buffer.len();
        self.pedals.spare_queued_presses(buffer.as_slice());
        if std::mem::take(&mut self.shed_late) {
            Self::flood_stored_keys(buffer, drain_queue);
        }
        let mut seam_rooms = [false; RENDER_CAPACITY];
        let mut seams = 0;
        let rendered = self.rendered;
        for item in rendered.as_slice() {
            match *item {
                Rendered::Event(mut event) => {
                    event.frame_offset = 2 * seams as u32;
                    if push_after_drain(buffer, event, drain_queue) {
                        self.pedals.track(&event);
                    }
                }
                Rendered::Seam => {
                    self.pedals.owe_lifts();
                    seam_rooms[seams] = has_room(buffer, drain_queue);
                    self.pay_edges(buffer, 2 * seams as u32 + 1, drain_queue);
                    seams += 1;
                }
            }
        }
        self.pedals.confirm_queued_live(buffer.as_slice());
        let at_seams = self.receive(buffer, seams);
        let delivered = buffer
            .iter()
            .fold(0u64, |ids, event| ids | (1u64 << event.event_id_hash));
        self.play_model(delivered, drain_room, &seam_rooms, &at_seams);
        self.queued.clear();
        self.rendered.clear();
    }

    /// Hand the instrument the block, answering its pedal at each of the
    /// block's `seams`.
    fn receive(&mut self, buffer: &MidiEventBuffer, seams: usize) -> [bool; RENDER_CAPACITY] {
        let mut at_seams = [false; RENDER_CAPACITY];
        let mut next_seam = 0;
        for event in buffer.iter() {
            while next_seam < seams && event.frame_offset > 2 * next_seam as u32 + 1 {
                at_seams[next_seam] = self.instrument.pedal_down;
                next_seam += 1;
            }
            self.instrument.receive(event);
        }
        for pedal_at_seam in &mut at_seams[next_seam..seams] {
            *pedal_at_seam = self.instrument.pedal_down;
        }
        at_seams
    }

    /// Play the block through the model in musical order, comparing the
    /// instrument's pedal with it at each seam and at the block's end.
    fn play_model(
        &mut self,
        delivered: u64,
        drain_room: bool,
        seam_rooms: &[bool; RENDER_CAPACITY],
        at_seams: &[bool; RENDER_CAPACITY],
    ) {
        self.model.play_live_moves(delivered);
        let settlement = self.model.settle_edge(drain_room);
        self.note_settlement(settlement);
        let mut seam = 0;
        let rendered = self.rendered;
        for item in rendered.as_slice() {
            match item {
                Rendered::Event(event) => self.model.render(event, delivered),
                Rendered::Seam => {
                    let settlement = self.model.seam(seam_rooms[seam]);
                    self.note_settlement(settlement);
                    self.coverage.seams_compared = true;
                    self.compare("at a loop seam", at_seams[seam]);
                    seam += 1;
                }
            }
        }
        self.compare("at the end of a block", self.instrument.pedal_down);
    }

    fn note_settlement(&mut self, settlement: Option<EdgeSettlement>) {
        if let Some(settlement) = settlement {
            self.coverage.note(settlement);
        }
    }

    fn compare(&mut self, at: &'static str, instrument_down: bool) {
        if self.mismatch.is_some() || instrument_down == self.model.pedal_down {
            return;
        }
        self.mismatch = Some(Mismatch {
            at,
            instrument_down,
            model_down: self.model.pedal_down,
        });
    }

    /// Live keys through the `SendMidiNote` arm until the buffer is full, and
    /// one more: the shedding rule drops a standing channel message for it,
    /// if one is queued. Keys are never shed, so the buffer stays full for
    /// the rest of the block.
    ///
    /// The keys that fit take the buffer's O(1) append, and only the one that
    /// overflows runs the shedding rule and the ledger, so the flood costs
    /// one scan however much room was left.
    fn flood(&mut self, buffer: &mut MidiEventBuffer) {
        pay_owed_live_releases(&mut self.pedals, |release| push(buffer, release));
        let overflowing = fill_with_keys(buffer);
        pay_owed_live_releases(&mut self.pedals, |release| push(buffer, release));
        if push(buffer, overflowing) {
            self.pedals.queue_live(&overflowing);
        } else {
            self.pedals.refuse_live(&overflowing);
        }
    }

    /// Stored keys the render pushes until the buffer is full, and one more,
    /// after the drain-end edges and payments: the shedding rule would drop a
    /// standing pedal press for them, but never one the drain queued.
    fn flood_stored_keys(buffer: &mut MidiEventBuffer, drain_queue: usize) {
        let overflowing = fill_with_keys(buffer);
        push_after_drain(buffer, overflowing, drain_queue);
    }

    /// The pedal matched the model at every block end and seam, the wheel is
    /// where the model put it, nothing is owed and no edge lift was redundant.
    fn is_settled(&self) -> bool {
        self.mismatch.is_none()
            && !self.owes_anything()
            && !self.redundant_edge_lift
            && self.instrument.wheel == self.model.wheel
    }

    fn owes_anything(&self) -> bool {
        self.pedals.owes_lifts() || self.pedals.owes_live_lifts() || self.pedals.owes_live_bends()
    }

    fn state(&self) -> String {
        format!(
            "first mismatch {}; instrument {:?}; model {{ pedal_down: {}, wheel: {}, claim: {}, stored_lane_down: {}, edge_owed: {} }}; \
             redundant edge lift {}, owes lifts {}, live lifts {}, live bends {}",
            self.mismatch
                .map_or_else(|| "none".to_owned(), Mismatch::describe),
            self.instrument,
            self.model.pedal_down,
            self.model.wheel,
            self.model.claim,
            self.model.stored_lane_down,
            self.model.edge_owed,
            self.redundant_edge_lift,
            self.pedals.owes_lifts(),
            self.pedals.owes_live_lifts(),
            self.pedals.owes_live_bends(),
        )
    }
}

/// Deliver twice, stop, and deliver twice more, with nothing refused or shed
/// and the player's foot left where it is: nothing stays owed, the wheel is
/// where the player last put it, and every block and seam had the pedal where
/// the model put it. The second block before the stop pays whatever the first
/// left owed, so a debt carried past its edge shows on the pedal before the
/// stop's own lift could hide it. Both finishes also check that no edge queued
/// a lift for a pedal already up where it sat.
const CLEAN_FINISH: [Token; 5] = [
    Token::Deliver,
    Token::Deliver,
    Token::Stop,
    Token::Deliver,
    Token::Deliver,
];

/// A stored press, then a stop, delivered with the prefix's armed refusal or
/// shed still in force. A claim the ledger credits wrongly shows only when a
/// stored press meets an edge after it: the edge spares the press for a foot
/// the player does not have, and the pedal stays down.
const CLAIM_PROBE: [Token; 6] = [
    Token::Deliver,
    Token::StoredPress,
    Token::Deliver,
    Token::Stop,
    Token::Deliver,
    Token::Deliver,
];

/// The player lifts and recentres, then a stop: whatever came before, the
/// instrument ends with the pedal up, the wheel centred and nothing owed.
const PLAYER_RELEASES: [Token; 6] = [
    Token::LiveLift,
    Token::LiveBendCentre,
    Token::Deliver,
    Token::Stop,
    Token::Deliver,
    Token::Deliver,
];

fn check_clean_finish(prefix: &Run, buffer: &mut MidiEventBuffer) -> Result<Coverage, String> {
    let mut run = *prefix;
    run.refuse_next = false;
    run.shed_next = false;
    run.shed_late = false;
    for token in CLEAN_FINISH {
        run.step(token, buffer);
    }
    if run.is_settled() {
        return Ok(run.coverage);
    }
    Err(format!("after a clean finish: {}", run.state()))
}

fn check_claim_probe(prefix: &Run, buffer: &mut MidiEventBuffer) -> Result<Coverage, String> {
    let mut run = *prefix;
    for token in CLAIM_PROBE {
        run.step(token, buffer);
    }
    if run.is_settled() {
        return Ok(run.coverage);
    }
    Err(format!(
        "after a stored press meets an edge: {}",
        run.state()
    ))
}

fn check_player_releases(prefix: &Run, buffer: &mut MidiEventBuffer) -> Result<Coverage, String> {
    let mut run = *prefix;
    for token in PLAYER_RELEASES {
        run.step(token, buffer);
    }
    let released = run.mismatch.is_none()
        && !run.owes_anything()
        && !run.redundant_edge_lift
        && !run.instrument.pedal_down
        && run.instrument.wheel == CENTRE;
    if released {
        return Ok(run.coverage);
    }
    Err(format!(
        "after the player's lift and recentre: {}",
        run.state()
    ))
}

struct Failure {
    sequence: Vec<Token>,
    reason: String,
}

struct Enumeration {
    buffer: MidiEventBuffer,
    path: [Token; MAX_DEPTH],
    coverage: Coverage,
    shortest: Option<Failure>,
}

impl Enumeration {
    /// Check `run` reached by the first `depth` tokens of the path, then each
    /// longer sequence through it, depth first, never deeper than the
    /// shortest failure already found.
    fn explore(&mut self, run: &Run, depth: usize) {
        let verdict = check_clean_finish(run, &mut self.buffer).and_then(|clean| {
            check_player_releases(run, &mut self.buffer).map(|released| (clean, released))
        });
        let verdict = verdict.and_then(|(clean, released)| {
            check_claim_probe(run, &mut self.buffer).map(|probed| (clean, released, probed))
        });
        match verdict {
            Ok((clean, released, probed)) => {
                self.coverage.merge(clean);
                self.coverage.merge(released);
                self.coverage.merge(probed);
            }
            Err(reason) => {
                self.record(depth, reason);
                return;
            }
        }
        let limit = self
            .shortest
            .as_ref()
            .map_or(MAX_DEPTH, |failure| failure.sequence.len());
        if depth >= limit {
            return;
        }
        for token in ALPHABET {
            let mut child = *run;
            child.step(token, &mut self.buffer);
            self.path[depth] = token;
            self.explore(&child, depth + 1);
        }
    }

    fn record(&mut self, depth: usize, reason: String) {
        if self
            .shortest
            .as_ref()
            .is_some_and(|failure| failure.sequence.len() <= depth)
        {
            return;
        }
        self.shortest = Some(Failure {
            sequence: self.path[..depth].to_vec(),
            reason,
        });
    }
}

/// Every sequence up to `MAX_DEPTH`, each followed by the clean and the
/// releasing finishes. `refuse-next` refuses at the door with no discard or
/// payment around it, a superset of the engine's reachable refusals that can
/// only add failures. The enumeration must reach every way the model settles
/// an edge, and compare the pedal at a loop seam, or it observes less than it
/// claims.
#[test]
fn every_short_sequence_leaves_the_pedal_and_wheel_where_the_contract_says() {
    let mut enumeration = Enumeration {
        buffer: MidiEventBuffer::new(),
        path: [Token::Deliver; MAX_DEPTH],
        coverage: Coverage::default(),
        shortest: None,
    };
    enumeration.explore(&Run::new(), 0);

    if let Some(failure) = enumeration.shortest {
        let tokens: Vec<&str> = failure.sequence.iter().map(|token| token.name()).collect();
        panic!(
            "shortest failing sequence [{}]: {}",
            tokens.join(" "),
            failure.reason
        );
    }
    assert_eq!(
        enumeration.coverage,
        Coverage {
            nothing_down: true,
            spared: true,
            lifted: true,
            no_room: true,
            seams_compared: true,
        },
        "every edge outcome and a seam comparison were reached"
    );
}

fn step_all(run: &mut Run, buffer: &mut MidiEventBuffer, tokens: &[Token]) {
    for token in tokens {
        run.step(*token, buffer);
    }
}

/// The player holds a pedal stored playback also holds. The release ends the
/// claim and sends nothing, so the arrangement's press stays down on the
/// instrument until its own lift arrives, or a stop lifts it because the claim
/// no longer spares it.
#[test]
fn a_release_of_a_live_claim_over_a_stored_press_keeps_the_pedal_down() {
    let mut buffer = MidiEventBuffer::new();
    let mut run = Run::new();
    step_all(
        &mut run,
        &mut buffer,
        &[
            Token::StoredPress,
            Token::Deliver,
            Token::LivePress,
            Token::Deliver,
        ],
    );
    run.step(Token::ReleaseLiveHolds, &mut buffer);
    assert_eq!(run.queued.len, 0, "the release sends no lift");
    run.step(Token::Deliver, &mut buffer);
    assert!(
        run.instrument.pedal_down,
        "the store's press stays down under the released claim"
    );

    let mut stopped = run;
    step_all(
        &mut stopped,
        &mut buffer,
        &[Token::Stop, Token::Deliver, Token::Deliver],
    );
    assert!(!stopped.instrument.pedal_down, "the stop lifts it");
    assert!(stopped.is_settled(), "{}", stopped.state());

    let mut written_lift = run;
    step_all(
        &mut written_lift,
        &mut buffer,
        &[Token::StoredLift, Token::Deliver],
    );
    assert!(!written_lift.instrument.pedal_down, "the written lift raises it");
    assert!(written_lift.is_settled(), "{}", written_lift.state());
}

/// Without the store's press the same release lifts the instrument.
#[test]
fn a_release_of_a_live_claim_the_store_does_not_hold_lifts_the_pedal() {
    let mut buffer = MidiEventBuffer::new();
    let mut run = Run::new();
    step_all(&mut run, &mut buffer, &[Token::LivePress, Token::Deliver]);
    assert!(run.instrument.pedal_down);
    step_all(
        &mut run,
        &mut buffer,
        &[Token::ReleaseLiveHolds, Token::Deliver],
    );
    assert!(!run.instrument.pedal_down);
    assert!(run.is_settled(), "{}", run.state());
}
