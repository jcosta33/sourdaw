//! Every sequence, up to [`MAX_DEPTH`] steps, of what the player, stored
//! playback, the device's door, a full buffer and the transport can do to one
//! channel's sustain pedal and wheel, run through the ledger exactly as the
//! scheduler calls it, and checked against a reference model.
//!
//! The model is read off the contract in `crates/daw-engine/AGENTS.md` (the
//! stored-pedal and shedding bullets), never off the ledger's bitfields:
//!
//! - the player's wheel is the last live bend they sent, whatever became of
//!   it, and Reset All Controllers centres it;
//! - the player's claim on the pedal is set by a live press the instrument
//!   received, whatever its value, and ended by any live lift or Reset All Controllers, whatever
//!   became of it, and by an All Notes Off the device took;
//! - the stored lane is down after a stored press the instrument received and
//!   up after any lift of the pedal or Reset All Controllers it received,
//!   whoever sent it: the player, an owed payment, stored playback or an
//!   edge; an edge owes the lane a lift when the
//!   lane is down at the edge, paid once no live move of the pedal is still
//!   queued, unless the lane is up by then or the claim covers the pedal,
//!   which settles it without a lift;
//! - the instrument's pedal is the last of those writes, in the order they
//!   were made: a lift a refusal or a discard owed lands, a delivered live
//!   press puts the pedal down again, and All Notes Off leaves it where it is.
//!
//! The harness calls the ledger in the scheduler's order: the `SendMidiNote`
//! arm pays owed live releases and then queues or refuses the message; the
//! drain's end pays owed live releases and then the owed edge lifts; the
//! render pushes stored events and tracks each one it queued; the device is
//! handed the block after MIDI FX, and the ledger confirms it. Every push goes
//! through the real block buffer and the real shedding rule.

use super::StoredPedals;
use crate::midi::channel_message_shedding::push_keeping_held_events;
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
const BENT: u16 = 12_000;
const CENTRE: u16 = 8_192;
/// Live messages and payments one block can queue before it is delivered.
const QUEUE_CAPACITY: usize = 32;
/// Stored events one block can render.
const STORED_CAPACITY: usize = 16;
/// Live pedal moves one block can carry.
const MOVES_CAPACITY: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Token {
    LivePress,
    LiveHalfPress,
    LiveLift,
    StoredPress,
    StoredLift,
    LiveBendOff,
    LiveBendCentre,
    LiveResetAllControllers,
    LiveAllNotesOff,
    RefuseNext,
    ShedNext,
    Deliver,
    Stop,
    Locate,
}

const ALPHABET: [Token; 14] = [
    Token::LivePress,
    Token::LiveHalfPress,
    Token::LiveLift,
    Token::StoredPress,
    Token::StoredLift,
    Token::LiveBendOff,
    Token::LiveBendCentre,
    Token::LiveResetAllControllers,
    Token::LiveAllNotesOff,
    Token::RefuseNext,
    Token::ShedNext,
    Token::Deliver,
    Token::Stop,
    Token::Locate,
];

impl Token {
    fn name(self) -> &'static str {
        match self {
            Self::LivePress => "live-press",
            Self::LiveHalfPress => "live-half-press",
            Self::LiveLift => "live-lift",
            Self::StoredPress => "stored-press",
            Self::StoredLift => "stored-lift",
            Self::LiveBendOff => "live-bend-12000",
            Self::LiveBendCentre => "live-bend-8192",
            Self::LiveResetAllControllers => "live-cc121",
            Self::LiveAllNotesOff => "live-cc123",
            Self::RefuseNext => "refuse-next",
            Self::ShedNext => "shed-next",
            Self::Deliver => "deliver",
            Self::Stop => "stop",
            Self::Locate => "locate",
        }
    }
}

/// The events appended to a fixed list, in order, without allocating.
#[derive(Clone, Copy)]
struct EventList<const N: usize> {
    events: [MidiNoteEvent; N],
    len: usize,
}

impl<const N: usize> EventList<N> {
    fn new() -> Self {
        Self {
            events: [MidiNoteEvent::channel_message(CHANNEL, MidiChannelMessage::Note); N],
            len: 0,
        }
    }

    fn push(&mut self, event: MidiNoteEvent) -> bool {
        assert!(self.len < N, "the harness list outgrew its {N} slots");
        self.events[self.len] = event;
        self.len += 1;
        true
    }

    fn as_slice(&self) -> &[MidiNoteEvent] {
        &self.events[..self.len]
    }

    fn clear(&mut self) {
        self.len = 0;
    }
}

/// A sustain pedal and a 14-bit wheel, moved by the block it is handed in order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Instrument {
    pedal_down: bool,
    wheel: u16,
}

impl Instrument {
    fn receive(&mut self, events: &[MidiNoteEvent]) {
        for event in events {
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
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PedalMove {
    Press,
    Lift,
    ResetAllControllers,
    AllNotesOff,
}

/// One live pedal move of the current block, and whether the device queued
/// it (`id` names the queued event) or refused it at the door.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct LiveMove {
    kind: PedalMove,
    queued: bool,
    id: u32,
}

/// What the contract says the instrument ends up with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Reference {
    wheel: u16,
    claim: bool,
    stored_lane_down: bool,
    edge_owed: bool,
    /// Lifts edges sent the instrument, one per owed lane it lifted.
    edge_lifts: u32,
    pedal_down: bool,
    moves: [Option<LiveMove>; MOVES_CAPACITY],
    moves_len: usize,
}

impl Reference {
    fn new() -> Self {
        Self {
            wheel: CENTRE,
            claim: false,
            stored_lane_down: false,
            edge_owed: false,
            edge_lifts: 0,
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

    fn block_moves(&self) -> impl Iterator<Item = LiveMove> + '_ {
        self.moves[..self.moves_len].iter().flatten().copied()
    }

    /// The block is delivered: the live moves take effect in the order the
    /// player made them, then an owed edge is settled at the block head
    /// unless a live move of the pedal was still queued, then the stored
    /// events the instrument received.
    fn deliver(&mut self, delivered: u64, room_for_edge_lift: bool, stored: &[MidiNoteEvent]) {
        let live_move_queued = self.block_moves().any(|live| live.queued);
        let moves = self.moves;
        for live in moves[..self.moves_len].iter().flatten().copied() {
            self.apply_live_move(live, delivered);
        }
        self.moves_len = 0;
        if self.edge_owed && !live_move_queued {
            self.settle_edge(room_for_edge_lift);
        }
        for event in stored {
            if !is_delivered(delivered, event.event_id_hash) {
                continue;
            }
            let down = is_press(event);
            self.stored_lane_down = down;
            self.pedal_down = down;
        }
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
                self.pedal_down = false;
                self.stored_lane_down = false;
            }
            PedalMove::AllNotesOff => {
                if live.queued {
                    self.claim = false;
                }
            }
        }
    }

    fn settle_edge(&mut self, room_for_lift: bool) {
        if !self.stored_lane_down {
            self.edge_owed = false;
            return;
        }
        if self.claim {
            self.stored_lane_down = false;
            self.edge_owed = false;
            return;
        }
        if room_for_lift {
            self.stored_lane_down = false;
            self.pedal_down = false;
            self.edge_owed = false;
            self.edge_lifts += 1;
        }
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

/// The ledger, the queues it is paid into, the instrument and the model, at
/// one point of a sequence.
#[derive(Clone, Copy)]
struct Run {
    pedals: StoredPedals,
    queued: EventList<QUEUE_CAPACITY>,
    stored: EventList<STORED_CAPACITY>,
    refuse_next: bool,
    shed_next: bool,
    next_id: u32,
    /// Lifts the ledger's edge payments queued.
    edge_lifts: u32,
    instrument: Instrument,
    model: Reference,
}

impl Run {
    fn new() -> Self {
        Self {
            pedals: StoredPedals::default(),
            queued: EventList::new(),
            stored: EventList::new(),
            refuse_next: false,
            shed_next: false,
            next_id: 1,
            edge_lifts: 0,
            instrument: Instrument {
                pedal_down: false,
                wheel: CENTRE,
            },
            model: Reference::new(),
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
            Token::StoredPress => self.store(sustain(STORED_PRESS)),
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
            Token::RefuseNext => self.refuse_next = true,
            Token::ShedNext => self.shed_next = true,
            Token::Deliver => self.deliver(buffer),
            Token::Stop | Token::Locate => self.transport_edge(),
        }
    }

    fn send_pedal_move(&mut self, kind: PedalMove, message: MidiChannelMessage) {
        let event = self.tagged(message);
        let queued = self.send_live(event);
        self.model.note_move(kind, queued, event.event_id_hash);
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

    /// A stored event the next render pushes, as the store hands it on.
    fn store(&mut self, message: MidiChannelMessage) {
        let event = self.tagged(message);
        self.stored.push(event);
    }

    /// Stop and locate both owe the stored pedals' lifts (`owe_all_releases`).
    fn transport_edge(&mut self) {
        self.pedals.owe_lifts();
        self.model.edge_owed |= self.model.stored_lane_down;
    }

    /// One callback for the device: what the drain queued, then a flood if
    /// one is armed, the drain's end payments, the render's stored pushes,
    /// and the block handed to the instrument and confirmed to the ledger.
    fn deliver(&mut self, buffer: &mut MidiEventBuffer) {
        buffer.clear();
        for event in self.queued.as_slice() {
            assert!(push(buffer, *event), "the drain's queue fits the buffer");
        }
        if std::mem::take(&mut self.shed_next) {
            self.flood(buffer);
        }
        pay_owed_live_releases(&mut self.pedals, |release| push(buffer, release));
        let room_for_edge_lift = buffer.len() < buffer.capacity() || buffer.sheddable_count() > 0;
        if self.pedals.owes_lifts() {
            let edge_lifts = &mut self.edge_lifts;
            self.pedals.pay_owed(|lift| {
                let queued = push(buffer, lift);
                *edge_lifts += u32::from(queued);
                queued
            });
        }
        for event in self.stored.as_slice() {
            if push(buffer, *event) {
                self.pedals.track(event);
            }
        }
        self.pedals.confirm_queued_live(buffer.as_slice());
        self.instrument.receive(buffer.as_slice());
        let delivered = buffer
            .iter()
            .fold(0u64, |ids, event| ids | (1u64 << event.event_id_hash));
        self.model
            .deliver(delivered, room_for_edge_lift, self.stored.as_slice());
        self.queued.clear();
        self.stored.clear();
    }

    /// Live keys through the `SendMidiNote` arm until the buffer is full, and
    /// one more: the shedding rule drops a standing channel message for it,
    /// if one is queued. Keys are never shed, so the buffer stays full for
    /// the rest of the block.
    fn flood(&mut self, buffer: &mut MidiEventBuffer) {
        for note in 0..=127u8 {
            let full = buffer.len() == buffer.capacity();
            pay_owed_live_releases(&mut self.pedals, |release| push(buffer, release));
            let key = key(note);
            if push(buffer, key) {
                self.pedals.queue_live(&key);
            } else {
                self.pedals.refuse_live(&key);
            }
            if full {
                return;
            }
        }
    }

    /// The ledger's edges sent exactly the lifts the model's did: no second
    /// lift beside one already on its way, none missing.
    fn edge_lifts_agree(&self) -> bool {
        self.edge_lifts == self.model.edge_lifts
    }

    fn owes_anything(&self) -> bool {
        self.pedals.owes_lifts() || self.pedals.owes_live_lifts() || self.pedals.owes_live_bends()
    }

    fn state(&self) -> String {
        format!(
            "instrument {:?}; model {{ pedal_down: {}, wheel: {}, claim: {}, stored_lane_down: {}, edge_owed: {}, edge_lifts: {} }}; \
             edge lifts {}, owes lifts {}, live lifts {}, live bends {}",
            self.instrument,
            self.model.pedal_down,
            self.model.wheel,
            self.model.claim,
            self.model.stored_lane_down,
            self.model.edge_owed,
            self.model.edge_lifts,
            self.edge_lifts,
            self.pedals.owes_lifts(),
            self.pedals.owes_live_lifts(),
            self.pedals.owes_live_bends(),
        )
    }
}

/// Deliver, stop, and deliver twice more, with nothing refused or shed and
/// the player's foot left where it is: nothing stays owed, the wheel is where
/// the player last put it, and the pedal is where the model says. Both
/// finishes also check that the edges sent the lifts the model's did.
const CLEAN_FINISH: [Token; 4] = [Token::Deliver, Token::Stop, Token::Deliver, Token::Deliver];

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

fn check_clean_finish(prefix: &Run, buffer: &mut MidiEventBuffer) -> Result<(), String> {
    let mut run = *prefix;
    run.refuse_next = false;
    run.shed_next = false;
    for token in CLEAN_FINISH {
        run.step(token, buffer);
    }
    let settled = !run.owes_anything()
        && run.edge_lifts_agree()
        && run.instrument.wheel == run.model.wheel
        && run.instrument.pedal_down == run.model.pedal_down;
    if settled {
        return Ok(());
    }
    Err(format!("after a clean finish: {}", run.state()))
}

fn check_player_releases(prefix: &Run, buffer: &mut MidiEventBuffer) -> Result<(), String> {
    let mut run = *prefix;
    for token in PLAYER_RELEASES {
        run.step(token, buffer);
    }
    let released = !run.owes_anything()
        && run.edge_lifts_agree()
        && !run.instrument.pedal_down
        && run.instrument.wheel == CENTRE;
    if released {
        return Ok(());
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
    nodes: usize,
    shortest: Option<Failure>,
}

impl Enumeration {
    /// Check `run` reached by the first `depth` tokens of the path, then each
    /// longer sequence through it, depth first, never deeper than the
    /// shortest failure already found.
    fn explore(&mut self, run: &Run, depth: usize) {
        self.nodes += 1;
        let verdict = check_clean_finish(run, &mut self.buffer)
            .and_then(|()| check_player_releases(run, &mut self.buffer));
        if let Err(reason) = verdict {
            self.record(depth, reason);
            return;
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

/// Every sequence of up to `MAX_DEPTH` steps: the prefix tree has one node
/// per sequence, so the count is the sum of the alphabet's powers.
fn sequence_count() -> usize {
    (0..=MAX_DEPTH as u32)
        .map(|depth| ALPHABET.len().pow(depth))
        .sum()
}

/// Every sequence up to `MAX_DEPTH`, each followed by the clean and the
/// releasing finishes. `refuse-next` refuses at the door with no discard or
/// payment around it, a superset of the engine's reachable refusals that can
/// only add failures.
#[test]
fn every_short_sequence_leaves_the_pedal_and_wheel_where_the_contract_says() {
    let mut enumeration = Enumeration {
        buffer: MidiEventBuffer::new(),
        path: [Token::Deliver; MAX_DEPTH],
        nodes: 0,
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
        enumeration.nodes,
        sequence_count(),
        "every sequence was checked"
    );
}
