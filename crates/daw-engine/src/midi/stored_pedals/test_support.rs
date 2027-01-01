use super::*;

pub(super) fn control(channel: i16, controller: u8, value: u8) -> MidiNoteEvent {
    MidiNoteEvent::channel_message(
        channel,
        MidiChannelMessage::ControlChange { controller, value },
    )
}

/// Pay the owed edge lifts into `queue`, answering the lifts queued.
pub(super) fn pay_edges(
    pedals: &mut StoredPedals,
    queue: &mut MidiEventBuffer,
) -> Vec<(i16, MidiChannelMessage)> {
    let before = queue.len();
    pedals.pay_owed(queue, |queue, event| queue.try_push(event));
    queue.as_slice()[before..]
        .iter()
        .map(|event| (event.channel, event.message))
        .collect()
}

/// Pay the owed edge lifts into an empty queue and hand the instrument
/// that queue.
pub(super) fn lifts(pedals: &mut StoredPedals) -> Vec<(i16, MidiChannelMessage)> {
    let mut queue = MidiEventBuffer::new();
    let paid = pay_edges(pedals, &mut queue);
    pedals.confirm_queued_live(queue.as_slice());
    paid
}

pub(super) fn queue_of(events: &[MidiNoteEvent]) -> MidiEventBuffer {
    let mut queue = MidiEventBuffer::new();
    for event in events {
        assert!(queue.try_push(*event));
    }
    queue
}

pub(super) fn deliver_live(pedals: &mut StoredPedals, event: MidiNoteEvent) {
    pedals.queue_live(&event);
    pedals.confirm_queued_live(&[event]);
}

pub(super) fn bend(channel: i16, value: u16) -> MidiNoteEvent {
    MidiNoteEvent::channel_message(channel, MidiChannelMessage::PitchBend { value })
}

/// Queue the owed lifts and bends, answering them as queued.
pub(super) fn pay_owed_live(pedals: &mut StoredPedals) -> Vec<MidiNoteEvent> {
    let mut paid = Vec::new();
    pedals.pay_owed_live_releases(|event| {
        paid.push(event);
        true
    });
    paid
}

/// Queue the owed lifts and bends and hand the instrument that queue.
pub(super) fn deliver_owed_live(pedals: &mut StoredPedals) -> Vec<(i16, MidiChannelMessage)> {
    let paid = pay_owed_live(pedals);
    pedals.confirm_queued_live(&paid);
    paid.iter()
        .map(|event| (event.channel, event.message))
        .collect()
}

pub(super) fn sustain_lift() -> MidiChannelMessage {
    MidiChannelMessage::ControlChange {
        controller: 64,
        value: 0,
    }
}

/// The player's sustain press on channel 0 queued, and the drain-end queue
/// holds `others` but not that press (a full buffer shed it). The edge's
/// lift for a stored press on channel 0 is paid unless one of `others`
/// counts as the player's press, which only a press of that pedal on that
/// channel does.
pub(super) fn lifts_paid_with_the_players_press_shed_from_a_queue_of(
    others: &[MidiNoteEvent],
) -> Vec<(i16, MidiChannelMessage)> {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 127));
    pedals.queue_live(&control(0, 64, 127));
    pedals.owe_lifts();
    let mut queue = queue_of(others);
    pay_edges(&mut pedals, &mut queue)
}

pub(super) fn sustain_lift_on_channel_0() -> Vec<(i16, MidiChannelMessage)> {
    vec![(
        0,
        MidiChannelMessage::ControlChange {
            controller: 64,
            value: 0,
        },
    )]
}

pub(super) const LAST_CHANNEL: i16 = 15;
pub(super) const ALL_PEDALS: [u8; 3] = [CC_SUSTAIN, CC_SOSTENUTO, CC_SOFT];

pub(super) fn pedal_lift(controller: u8) -> (i16, MidiChannelMessage) {
    (
        LAST_CHANNEL,
        MidiChannelMessage::ControlChange {
            controller,
            value: 0,
        },
    )
}

pub(super) fn deliver_all_pedal_presses_on_last_channel(pedals: &mut StoredPedals) {
    for controller in ALL_PEDALS {
        deliver_live(pedals, control(LAST_CHANNEL, controller, 127));
    }
}

/// The channels a per-pedal scenario runs on: the first and the last, so an
/// index fixed at channel 0 fails on the last.
pub(super) const CHANNELS_UNDER_TEST: [i16; 2] = [0, LAST_CHANNEL];

/// Run `scenario` for each of the three pedals on each channel under test,
/// handing it a label naming the pedal and channel.
pub(super) fn for_each_pedal_and_channel(mut scenario: impl FnMut(u8, i16, &str)) {
    for controller in ALL_PEDALS {
        for channel in CHANNELS_UNDER_TEST {
            scenario(
                controller,
                channel,
                &format!("CC{controller} on channel {channel}"),
            );
        }
    }
}

pub(super) fn lift_on(channel: i16, controller: u8) -> (i16, MidiChannelMessage) {
    (
        channel,
        MidiChannelMessage::ControlChange {
            controller,
            value: 0,
        },
    )
}
