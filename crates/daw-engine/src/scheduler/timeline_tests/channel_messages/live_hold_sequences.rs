//! What a hosted device does with a live pedal message it refuses (#7685),
//! read from the fixture the renderer's fake engine reads too
//! (`midi/fixtures/live_hold_refusal_cases.txt`), so the engine and the fake
//! cannot disagree about it.

use super::*;

const BLOCK: usize = 64;

/// Fill the device's block buffer with keys, which nothing sheds.
fn flood_with_keys(harness: &mut Harness) {
    for note in 0..=127 {
        harness.send(GraphCommand::SendMidiNote(7, note_on(note)));
    }
}

/// Hand the device a block, then release the keys a flood left sounding and
/// hand it one more.
fn render_and_release_flood(harness: &mut Harness) {
    harness.render(BLOCK);
    for note in 0..=127 {
        harness.send(GraphCommand::SendMidiNote(7, release_note(0, note, 0)));
    }
    harness.render(BLOCK);
}

const REFUSAL_CASES: &str = include_str!("../../../midi/fixtures/live_hold_refusal_cases.txt");
const REFUSAL_EVENTS: [&str; 8] = [
    "press64",
    "lift64",
    "cc121",
    "cc123",
    "bypass",
    "unbypass",
    "buffer-full",
    "block",
];
const DELIVERED_NAMES: [&str; 4] = ["press64", "lift64", "cc121", "cc123"];

struct RefusalCase {
    id: &'static str,
    events: Vec<&'static str>,
    expected: String,
}

fn is_case_line(line: &str) -> bool {
    !line.is_empty() && !line.starts_with('#')
}

/// One fixture row, refusing any token outside the fixture's vocabulary.
fn parse_refusal_case(line: &'static str) -> RefusalCase {
    let fields: Vec<&str> = line.split('|').map(str::trim).collect();
    let [id, events, expected] = fields[..] else {
        panic!("a case line has three `|`-separated fields: `{line}`");
    };
    let events: Vec<&str> = events.split_whitespace().collect();
    for event in &events {
        assert!(
            REFUSAL_EVENTS.contains(event),
            "unknown event `{event}` in `{line}`"
        );
    }
    let mut held = None;
    let mut delivered = None;
    let mut owed = None;
    for token in expected.split_whitespace() {
        match token.split_once('=') {
            Some(("held", value @ ("none" | "64"))) => held = Some(value),
            Some(("delivered", value))
                if value == "none"
                    || value.split(',').all(|name| DELIVERED_NAMES.contains(&name)) =>
            {
                delivered = Some(value);
            }
            Some(("owed", value @ ("yes" | "no"))) => owed = Some(value),
            _ => panic!("unknown end-state token `{token}` in `{line}`"),
        }
    }
    let held = held.unwrap_or_else(|| panic!("no `held` in `{line}`"));
    let delivered = delivered.unwrap_or_else(|| panic!("no `delivered` in `{line}`"));
    let owed = owed.unwrap_or_else(|| panic!("no `owed` in `{line}`"));
    RefusalCase {
        id,
        events,
        expected: format!("held={held} delivered={delivered} owed={owed}"),
    }
}

/// The pedal and mode messages the instrument received, named as the fixture
/// names them.
fn delivered_names(received: &Arc<Mutex<Vec<ReceivedMessage>>>) -> Vec<&'static str> {
    messages(received)
        .into_iter()
        .map(|(_, _, message)| match message {
            MidiChannelMessage::ControlChange {
                controller: 64,
                value: 0,
            } => "lift64",
            MidiChannelMessage::ControlChange { controller: 64, .. } => "press64",
            MidiChannelMessage::ControlChange {
                controller: 121, ..
            } => "cc121",
            MidiChannelMessage::ControlChange {
                controller: 123, ..
            } => "cc123",
            other => panic!("the fixture names no delivery {other:?}"),
        })
        .collect()
}

/// The sustain as the instrument reads the messages it received: a press
/// holds it, and a lift or Reset All Controllers lets it go.
fn sustain_held(delivered: &[&str]) -> bool {
    delivered.iter().fold(false, |held, name| match *name {
        "press64" => true,
        "lift64" | "cc121" => false,
        _ => held,
    })
}

/// The end state one case leaves, in the fixture's own words.
fn run_refusal_case(case: &RefusalCase) -> String {
    let mut harness = Harness::new(32);
    let received = track_with_message_recorder(&mut harness, 1, 7);
    let mut flooded = false;
    for event in case.events.iter().copied().chain(["block"]) {
        match event {
            "press64" => drop(harness.send(live_control(64, 127))),
            "lift64" => drop(harness.send(live_control(64, 0))),
            "cc121" => drop(harness.send(live_control(121, 0))),
            "cc123" => drop(harness.send(live_control(123, 0))),
            "bypass" => drop(harness.send(GraphCommand::SetBypass(7, true))),
            "unbypass" => drop(harness.send(GraphCommand::SetBypass(7, false))),
            "buffer-full" => {
                flood_with_keys(&mut harness);
                flooded = true;
            }
            "block" if flooded => {
                render_and_release_flood(&mut harness);
                flooded = false;
            }
            "block" => drop(harness.render(BLOCK)),
            other => panic!("unknown event `{other}`"),
        }
    }
    let delivered = delivered_names(&received);
    let held = if sustain_held(&delivered) {
        "64"
    } else {
        "none"
    };
    let delivered = if delivered.is_empty() {
        "none".to_owned()
    } else {
        delivered.join(",")
    };
    let slot = harness
        .scheduler
        .effect_index
        .lookup(7)
        .expect("the device stays in the table");
    let owed = if harness.scheduler.effects[slot]
        .stored_pedals
        .owes_live_lifts()
    {
        "yes"
    } else {
        "no"
    };
    format!("held={held} delivered={delivered} owed={owed}")
}

/// Every row of the shared fixture, run on a real device: the engine keeps the
/// refusal contract the renderer's fake engine is held to.
#[test]
fn a_refused_live_pedal_message_does_what_the_shared_fixture_says() {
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
    assert!(!cases.is_empty(), "the fixture holds cases");
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}
