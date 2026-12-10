//! What a hosted device does with a live pedal or bend it refuses (#7685).
//!
//! The refusal contract is read from the fixture the renderer's fake engine
//! reads too (`midi/fixtures/live_hold_refusal_cases.txt`), so the engine and
//! the fake cannot disagree about it. The sequences below then try to strand a
//! pedal or a bent wheel the player holds: each starts from a sustain and an
//! off-centre wheel the instrument received, runs one disruption or an
//! adjacent pair of them, then the player's lift and recentre, and asserts
//! that the messages the instrument received leave nothing down and the wheel
//! centred.

use assert_no_alloc::assert_no_alloc;

use super::*;

const BLOCK: usize = 64;
const PEDALS: [u8; 3] = [64, 66, 67];
const PITCH_BEND_CENTRE: u16 = 8_192;
const BENT: u16 = 12_000;
/// Room for every message a case can deliver, a flood of keys and their
/// releases included, so the recorder never grows on the audio thread.
const RECORDER_CAPACITY: usize = 4_096;

/// What the instrument has down and where its wheel sits on each channel, as
/// the messages it received leave it: a pedal reads as an instrument reads it
/// (sustain above 0, the switch pedals from 64), Reset All Controllers lifts
/// the pedals and centres the wheel, and All Notes Off moves neither.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct InstrumentModel {
    pedals: [[bool; 3]; 16],
    wheel: [u16; 16],
}

impl InstrumentModel {
    fn from_received(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Self {
        let mut model = Self {
            pedals: [[false; 3]; 16],
            wheel: [PITCH_BEND_CENTRE; 16],
        };
        for (_, channel, message) in messages(received) {
            let channel = usize::try_from(channel).expect("a MIDI channel");
            match message {
                MidiChannelMessage::ControlChange {
                    controller: 121, ..
                } => {
                    model.pedals[channel] = [false; 3];
                    model.wheel[channel] = PITCH_BEND_CENTRE;
                }
                MidiChannelMessage::ControlChange { controller, value } => {
                    if let Some(pedal) =
                        PEDALS.iter().position(|candidate| *candidate == controller)
                    {
                        model.pedals[channel][pedal] = if controller == 64 {
                            value > 0
                        } else {
                            value >= 64
                        };
                    }
                }
                MidiChannelMessage::PitchBend { value } => model.wheel[channel] = value,
                _ => {}
            }
        }
        model
    }

    /// The pedals still down and the wheels still bent, by name.
    fn stranded(&self) -> Vec<String> {
        let mut stranded = Vec::new();
        for (channel, pedals) in self.pedals.iter().enumerate() {
            for (pedal, down) in PEDALS.iter().zip(pedals) {
                if *down {
                    stranded.push(format!("channel {channel} pedal {pedal} down"));
                }
            }
            if self.wheel[channel] != PITCH_BEND_CENTRE {
                stranded.push(format!(
                    "channel {channel} wheel at {}",
                    self.wheel[channel]
                ));
            }
        }
        stranded
    }

    /// The pedals still down, channel by channel, in the fixture's words.
    fn held_names(&self) -> String {
        let mut names = Vec::new();
        for (channel, pedals) in (0i16..).zip(self.pedals) {
            for (pedal, down) in PEDALS.iter().zip(pedals) {
                if down {
                    names.push(on_channel(&pedal.to_string(), channel));
                }
            }
        }
        list_or_none(names, "none")
    }

    /// The channels whose wheel is off centre, in the fixture's words.
    fn wheel_names(&self) -> String {
        let names = (0i16..)
            .zip(self.wheel)
            .filter(|(_, value)| *value != PITCH_BEND_CENTRE)
            .map(|(channel, _)| on_channel("off", channel))
            .collect();
        list_or_none(names, "centre")
    }
}

/// A recording instrument on track 1 as device 7, whose log has room for the
/// whole case and whose lock has been taken once, so neither allocates on the
/// audio thread.
fn track_with_roomy_recorder(harness: &mut Harness) -> Arc<Mutex<Vec<ReceivedMessage>>> {
    track_with_constant_clip(harness, 1, 101, 1.0, 8_192);
    let received = Arc::new(Mutex::new(Vec::with_capacity(RECORDER_CAPACITY)));
    drop(received.lock().expect("the received message log"));
    let instrument = Box::new(MessageRecordingInstrument {
        processed: 0,
        received: Arc::clone(&received),
    });
    insert_track_generator(harness, 1, 7, instrument, 0);
    received
}

fn live_bend(value: u16) -> GraphCommand {
    GraphCommand::SendMidiNote(
        7,
        MidiNoteEvent::channel_message(0, MidiChannelMessage::PitchBend { value }),
    )
}

/// Fill the device's block buffer with keys, which nothing sheds.
fn flood_with_keys(harness: &mut Harness) {
    for note in 0..=127 {
        harness.send(GraphCommand::SendMidiNote(7, note_on(note)));
    }
}

/// Release the keys a flood left sounding.
fn release_flood(harness: &mut Harness) {
    for note in 0..=127 {
        harness.send(GraphCommand::SendMidiNote(7, release_note(0, note, 0)));
    }
}

/// Take the instrument off track 1, leaving it registered and placed nowhere.
fn remove_instrument() -> GraphCommand {
    GraphCommand::RemoveTrackDevice {
        track_id: 1,
        effect_id: 7,
    }
}

/// Put the instrument back at the head of track 1.
fn reinsert_instrument() -> GraphCommand {
    insert_track_device(1, generator(7), 0)
}

/// One audio callback: the drain, which pays what the last block could not,
/// then the render (`audio_thread.rs` runs `update_graph` before every block).
fn callback(harness: &mut Harness, frames: usize) {
    harness.scheduler.update_graph();
    harness.render(frames);
}

/// Hand the device a block, then release the keys a flood left sounding and
/// hand it one more.
fn render_and_release_flood(harness: &mut Harness) {
    callback(harness, BLOCK);
    release_flood(harness);
    callback(harness, BLOCK);
}

const REFUSAL_CASES: &str = include_str!("../../../midi/fixtures/live_hold_refusal_cases.txt");
/// The rows the fixture holds at least, so a row lost in an edit fails the
/// run instead of shrinking it.
const MIN_REFUSAL_CASES: usize = 38;
/// The live channel messages a row sends, each on channel 0 or on the channel
/// an `@<channel>` suffix names.
const CHANNEL_MESSAGE_NAMES: [&str; 10] = [
    "press64", "lift64", "press66", "lift66", "press67", "lift67", "bend+", "bendC", "cc121",
    "cc123",
];
const DEVICE_EVENTS: [&str; 6] = [
    "bypass",
    "unbypass",
    "remove",
    "reinsert",
    "buffer-full",
    "block",
];
const END_STATE_KEYS: [&str; 5] = ["held", "wheel", "delivered", "owed", "owed-bend"];

struct RefusalCase {
    id: &'static str,
    events: Vec<&'static str>,
    expected: String,
}

fn is_case_line(line: &str) -> bool {
    !line.is_empty() && !line.starts_with('#')
}

/// A fixture name and the channel its `@<channel>` suffix names (1 to 15,
/// spelled without a leading zero), or channel 0 when it has none.
fn split_channel(token: &str) -> Option<(&str, i16)> {
    let Some((name, text)) = token.split_once('@') else {
        return Some((token, 0));
    };
    let channel: i16 = text.parse().ok()?;
    ((1..16).contains(&channel) && channel.to_string() == text).then_some((name, channel))
}

fn names_one_of(token: &str, names: &[&str]) -> bool {
    split_channel(token).is_some_and(|(name, _)| names.contains(&name))
}

/// `none`, or a `,`-separated list of `names`, each with an optional channel.
fn lists_only(value: &str, names: &[&str]) -> bool {
    value == "none" || value.split(',').all(|token| names_one_of(token, names))
}

fn is_end_state_value(key: &str, value: &str) -> bool {
    match key {
        "held" => lists_only(value, &["64", "66", "67"]),
        "wheel" => value == "centre" || value.split(',').all(|token| names_one_of(token, &["off"])),
        "delivered" => lists_only(value, &CHANNEL_MESSAGE_NAMES),
        _ => matches!(value, "yes" | "no"),
    }
}

/// One fixture row, refusing any token outside the fixture's vocabulary and
/// any end-state key named twice.
fn parse_refusal_case(line: &'static str) -> RefusalCase {
    let fields: Vec<&str> = line.split('|').map(str::trim).collect();
    let [id, events, expected] = fields[..] else {
        panic!("a case line has three `|`-separated fields: `{line}`");
    };
    let events: Vec<&str> = events.split_whitespace().collect();
    for event in &events {
        assert!(
            DEVICE_EVENTS.contains(event) || names_one_of(event, &CHANNEL_MESSAGE_NAMES),
            "unknown event `{event}` in `{line}`"
        );
    }
    let mut values: [Option<&str>; END_STATE_KEYS.len()] = [None; END_STATE_KEYS.len()];
    for token in expected.split_whitespace() {
        let (key, value) = token
            .split_once('=')
            .unwrap_or_else(|| panic!("unknown end-state token `{token}` in `{line}`"));
        let slot = END_STATE_KEYS
            .iter()
            .position(|known| *known == key)
            .filter(|_| is_end_state_value(key, value))
            .unwrap_or_else(|| panic!("unknown end-state token `{token}` in `{line}`"));
        assert!(
            values[slot].replace(value).is_none(),
            "duplicate end-state key `{key}` in `{line}`"
        );
    }
    let tokens: Vec<String> = END_STATE_KEYS
        .iter()
        .zip(values)
        .map(|(key, value)| {
            let value = value.unwrap_or_else(|| panic!("no `{key}` in `{line}`"));
            format!("{key}={value}")
        })
        .collect();
    RefusalCase {
        id,
        events,
        expected: tokens.join(" "),
    }
}

/// A fixture name on `channel`: bare on channel 0, `name@<channel>` otherwise.
fn on_channel(name: &str, channel: i16) -> String {
    if channel == 0 {
        return name.to_owned();
    }
    format!("{name}@{channel}")
}

fn list_or_none(names: Vec<String>, none: &str) -> String {
    if names.is_empty() {
        return none.to_owned();
    }
    names.join(",")
}

/// The pedal, bend and mode messages the instrument received, named as the
/// fixture names them.
fn delivered_names(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> String {
    let names = messages(received)
        .into_iter()
        .map(|(_, channel, message)| {
            let name = match message {
                MidiChannelMessage::ControlChange {
                    controller: pedal @ (64 | 66 | 67),
                    value: 0,
                } => format!("lift{pedal}"),
                MidiChannelMessage::ControlChange {
                    controller: pedal @ (64 | 66 | 67),
                    ..
                } => format!("press{pedal}"),
                MidiChannelMessage::ControlChange {
                    controller: mode @ (121 | 123),
                    ..
                } => format!("cc{mode}"),
                MidiChannelMessage::PitchBend { value: BENT } => "bend+".to_owned(),
                MidiChannelMessage::PitchBend {
                    value: PITCH_BEND_CENTRE,
                } => "bendC".to_owned(),
                other => panic!("the fixture names no delivery {other:?}"),
            };
            on_channel(&name, channel)
        })
        .collect();
    list_or_none(names, "none")
}

/// The live channel message a fixture event names, sent to the device.
fn live_message(event: &str) -> GraphCommand {
    let (name, channel) = split_channel(event).expect("a parsed event");
    let message = match name {
        "press64" => control(64, 127),
        "lift64" => control(64, 0),
        "press66" => control(66, 127),
        "lift66" => control(66, 0),
        "press67" => control(67, 127),
        "lift67" => control(67, 0),
        "bend+" => MidiChannelMessage::PitchBend { value: BENT },
        "bendC" => MidiChannelMessage::PitchBend {
            value: PITCH_BEND_CENTRE,
        },
        "cc121" => control(121, 0),
        "cc123" => control(123, 0),
        other => panic!("unknown event `{other}`"),
    };
    GraphCommand::SendMidiNote(7, MidiNoteEvent::channel_message(channel, message))
}

fn yes_or_no(answer: bool) -> &'static str {
    if answer {
        "yes"
    } else {
        "no"
    }
}

/// Apply one command on the drain, which must not allocate.
fn send_unallocating(harness: &mut Harness, command: GraphCommand) {
    assert_no_alloc(|| {
        harness.send(command);
    });
}

/// One audio callback over buffers sized outside it, which must not
/// allocate.
fn callback_unallocating(harness: &mut Harness, left: &mut [f32], right: &mut [f32]) {
    assert_no_alloc(|| {
        harness.scheduler.update_graph();
        harness.scheduler.process_block(left, right, BLOCK);
    });
}

/// The end state one case leaves, in the fixture's own words. Every refusal
/// and every payment runs on the drain or the render under the allocation
/// guard.
fn run_refusal_case(case: &RefusalCase) -> String {
    let harness = &mut Harness::new(32);
    let received = track_with_roomy_recorder(harness);
    let mut left = vec![0.0; BLOCK];
    let mut right = vec![0.0; BLOCK];
    let mut flooded = false;
    for event in case.events.iter().copied().chain(["block"]) {
        match event {
            "bypass" => send_unallocating(harness, GraphCommand::SetBypass(7, true)),
            "unbypass" => send_unallocating(harness, GraphCommand::SetBypass(7, false)),
            "remove" => send_unallocating(harness, remove_instrument()),
            "reinsert" => send_unallocating(harness, reinsert_instrument()),
            "buffer-full" => {
                assert_no_alloc(|| flood_with_keys(harness));
                flooded = true;
            }
            "block" if flooded => {
                callback_unallocating(harness, &mut left, &mut right);
                assert_no_alloc(|| release_flood(harness));
                callback_unallocating(harness, &mut left, &mut right);
                flooded = false;
            }
            "block" => callback_unallocating(harness, &mut left, &mut right),
            message => send_unallocating(harness, live_message(message)),
        }
    }
    let model = InstrumentModel::from_received(&received);
    let slot = harness
        .scheduler
        .effect_index
        .lookup(7)
        .expect("the device stays in the table");
    let stored_pedals = &harness.scheduler.effects[slot].stored_pedals;
    format!(
        "held={} wheel={} delivered={} owed={} owed-bend={}",
        model.held_names(),
        model.wheel_names(),
        delivered_names(&received),
        yes_or_no(stored_pedals.owes_live_lifts()),
        yes_or_no(stored_pedals.owes_live_bends()),
    )
}

/// Every row of the shared fixture, run on a real device: the engine keeps the
/// refusal contract the renderer's fake engine is held to.
#[test]
fn a_refused_live_pedal_or_bend_does_what_the_shared_fixture_says() {
    let lines: Vec<&'static str> = REFUSAL_CASES
        .lines()
        .map(str::trim)
        .filter(|line| is_case_line(line))
        .collect();
    let cases: Vec<RefusalCase> = lines.iter().map(|line| parse_refusal_case(line)).collect();

    let mismatches: Vec<String> = cases
        .iter()
        .filter_map(|case| {
            let observed = run_refusal_case(case);
            (observed != case.expected).then(|| {
                format!(
                    "{}: expected `{}`, observed `{observed}`",
                    case.id, case.expected
                )
            })
        })
        .collect();

    assert_eq!(cases.len(), lines.len(), "every row of the fixture ran");
    assert!(
        cases.len() >= MIN_REFUSAL_CASES,
        "the fixture holds {} rows, fewer than {MIN_REFUSAL_CASES}",
        cases.len()
    );
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}

#[test]
#[should_panic(expected = "duplicate end-state key `held`")]
fn a_fixture_row_naming_an_end_state_key_twice_is_refused() {
    parse_refusal_case(
        "x | press64 | held=none held=64 wheel=centre delivered=none owed=no owed-bend=no",
    );
}

#[test]
#[should_panic(expected = "unknown event `press64@0`")]
fn a_fixture_event_spelling_channel_0_is_refused() {
    parse_refusal_case(
        "x | press64@0 | held=none wheel=centre delivered=none owed=no owed-bend=no",
    );
}

/// When input stops reaching a device, the renderer sends it a value-0 pedal
/// and a centred bend through the same live arm the player's messages take. A
/// bypassed device refuses both, and is handed both the moment it is
/// unbypassed.
#[test]
fn the_renderers_release_on_a_target_switch_reaches_a_bypassed_instrument_on_unbypass() {
    let harness = &mut Harness::new(32);
    let received = track_with_roomy_recorder(harness);
    harness.send(live_control(64, 127));
    harness.send(live_bend(BENT));
    callback(harness, BLOCK);
    harness.send(GraphCommand::SetBypass(7, true));

    harness.send(live_control(64, 0));
    harness.send(live_bend(PITCH_BEND_CENTRE));
    callback(harness, BLOCK);
    assert_eq!(
        InstrumentModel::from_received(&received).stranded(),
        vec!["channel 0 pedal 64 down", "channel 0 wheel at 12000"],
        "nothing reaches a bypassed device"
    );

    harness.send(GraphCommand::SetBypass(7, false));
    callback(harness, BLOCK);
    assert_eq!(
        InstrumentModel::from_received(&received).stranded(),
        Vec::<String>::new()
    );
}

/// A lift and a bend stay owed until the instrument receives them: payment
/// queues them at the head of the player's next message, a bypass in the same
/// drain has the block discard that queue unread, and the unbypass pays them
/// again.
#[test]
fn an_owed_lift_and_bend_a_bypass_discards_from_the_queue_are_paid_again() {
    let harness = &mut Harness::new(32);
    let received = track_with_roomy_recorder(harness);
    harness.send(live_control(64, 127));
    harness.send(live_bend(BENT));
    callback(harness, BLOCK);
    flood_with_keys(harness);
    harness.send(live_control(64, 0));
    harness.send(live_bend(PITCH_BEND_CENTRE));
    // The callback's own drain finds the buffer still full, so nothing is
    // paid until the player's next message.
    callback(harness, BLOCK);

    harness.send_in_one_drain([
        GraphCommand::SendMidiNote(7, release_note(0, 0, 0)),
        GraphCommand::SetBypass(7, true),
    ]);
    callback(harness, BLOCK);
    harness.send(GraphCommand::SetBypass(7, false));
    callback(harness, BLOCK);
    callback(harness, BLOCK);

    assert_eq!(
        InstrumentModel::from_received(&received).stranded(),
        Vec::<String>::new()
    );
}

/// A recentre the device took, then shed for a flood of keys pushed behind it
/// in the same drain, never reached the instrument: it is owed, and paid at
/// the next block.
#[test]
fn a_live_recentre_a_flood_of_keys_sheds_is_owed_and_paid() {
    let harness = &mut Harness::new(32);
    let received = track_with_roomy_recorder(harness);
    harness.send(live_bend(BENT));
    callback(harness, BLOCK);

    harness.send(live_bend(PITCH_BEND_CENTRE));
    flood_with_keys(harness);
    render_and_release_flood(harness);
    callback(harness, BLOCK);

    assert_eq!(
        InstrumentModel::from_received(&received).stranded(),
        Vec::<String>::new()
    );
}

/// One way the engine stops a live hold reaching the instrument, or moves it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Disruption {
    Stop,
    Locate,
    LoopWrap,
    ResetAllControllers,
    AllNotesOff,
    Bypass,
    FullBuffer,
    PlacedNowhere,
}

/// The order the pairs are drawn from: each disruption alone, then each with
/// the next.
const DISRUPTIONS: [Disruption; 8] = [
    Disruption::Stop,
    Disruption::Locate,
    Disruption::LoopWrap,
    Disruption::ResetAllControllers,
    Disruption::AllNotesOff,
    Disruption::Bypass,
    Disruption::FullBuffer,
    Disruption::PlacedNowhere,
];

impl Disruption {
    /// A message or a transport edge reaches the device in a block of its own;
    /// a bypass, a flood or a removal holds until it is settled.
    fn apply(self, harness: &mut Harness) {
        match self {
            Self::Stop => {
                harness.send(GraphCommand::SetTransport(TransportState::default()));
                callback(harness, BLOCK);
            }
            Self::Locate => {
                harness.playing();
                harness.send(GraphCommand::SeekFrames(4_096));
                callback(harness, BLOCK);
            }
            Self::LoopWrap => {
                harness.playing();
                harness.send(GraphCommand::SetLoopRegion(LoopRegion {
                    enabled: true,
                    start_frame: 0,
                    end_frame: (BLOCK * 2) as u64,
                }));
                callback(harness, BLOCK * 3);
                harness.send(GraphCommand::SetLoopRegion(LoopRegion {
                    enabled: false,
                    start_frame: 0,
                    end_frame: (BLOCK * 2) as u64,
                }));
            }
            Self::ResetAllControllers => {
                harness.send(live_control(121, 0));
                callback(harness, BLOCK);
            }
            Self::AllNotesOff => {
                harness.send(live_control(123, 0));
                callback(harness, BLOCK);
            }
            Self::Bypass => drop(harness.send(GraphCommand::SetBypass(7, true))),
            Self::FullBuffer => flood_with_keys(harness),
            Self::PlacedNowhere => drop(harness.send(remove_instrument())),
        }
    }

    /// Hand the device back what the disruption took, after the player's lift.
    fn settle(self, harness: &mut Harness) {
        match self {
            Self::Bypass => drop(harness.send(GraphCommand::SetBypass(7, false))),
            Self::FullBuffer => render_and_release_flood(harness),
            Self::PlacedNowhere => drop(harness.send(reinsert_instrument())),
            Self::Stop
            | Self::Locate
            | Self::LoopWrap
            | Self::ResetAllControllers
            | Self::AllNotesOff => {}
        }
    }
}

/// What the instrument is left holding after the player's sustain and bend,
/// `disruptions`, the player's lift and recentre, and the disruptions handing
/// the device back.
fn stranded_after(disruptions: &[Disruption]) -> Vec<String> {
    let harness = &mut Harness::new(32);
    let received = track_with_roomy_recorder(harness);
    harness.playing();
    harness.send(live_control(64, 127));
    harness.send(live_bend(BENT));
    callback(harness, BLOCK);
    assert_eq!(
        InstrumentModel::from_received(&received).stranded(),
        vec!["channel 0 pedal 64 down", "channel 0 wheel at 12000"],
        "the instrument holds the player's sustain and bend before {disruptions:?}"
    );
    for disruption in disruptions {
        disruption.apply(harness);
    }
    harness.send(live_control(64, 0));
    harness.send(live_bend(PITCH_BEND_CENTRE));
    for disruption in disruptions.iter().rev() {
        disruption.settle(harness);
    }
    callback(harness, BLOCK);
    callback(harness, BLOCK);
    InstrumentModel::from_received(&received).stranded()
}

fn disruption_sequences() -> Vec<Vec<Disruption>> {
    let alone = DISRUPTIONS.iter().map(|disruption| vec![*disruption]);
    let pairs = DISRUPTIONS.windows(2).map(<[Disruption]>::to_vec);
    alone.chain(pairs).collect()
}

/// No disruption, alone or followed by the next in the table, leaves the
/// instrument holding a pedal or a bent wheel once the player has let go.
#[test]
fn no_disruption_strands_the_players_pedal_or_wheel() {
    let sequences = disruption_sequences();
    let stranding: Vec<String> = sequences
        .iter()
        .filter_map(|sequence| {
            let stranded = stranded_after(sequence);
            (!stranded.is_empty()).then(|| format!("{sequence:?}: {}", stranded.join(", ")))
        })
        .collect();

    assert_eq!(
        sequences.len(),
        DISRUPTIONS.len() * 2 - 1,
        "each disruption alone and each adjacent pair"
    );
    assert!(stranding.is_empty(), "{}", stranding.join("\n"));
}
