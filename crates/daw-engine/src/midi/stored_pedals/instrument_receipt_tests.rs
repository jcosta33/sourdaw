use super::test_support::*;
use super::*;

/// All Notes Off ends the claim an edge reads, but the instrument keeps
/// the pedal down, so a lift refused after it is still owed.
#[test]
fn a_lift_refused_after_all_notes_off_is_owed_for_the_pedal_the_instrument_holds() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    deliver_live(&mut pedals, control(0, CC_ALL_NOTES_OFF, 0));
    pedals.refuse_live(&control(0, 64, 0));

    assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
}

/// Only a lift or Reset All Controllers the instrument receives lets go
/// of the pedal it has down; after one, a refused lift owes nothing.
#[test]
fn a_received_lift_or_reset_lets_the_instruments_pedal_go() {
    let received_releases = [control(0, 64, 0), control(0, CC_RESET_ALL_CONTROLLERS, 0)];
    for release in received_releases {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(0, 64, 127));
        pedals.confirm_queued_live(&[release]);
        pedals.refuse_live(&control(0, 64, 0));
        assert!(
            !pedals.owes_live_lifts(),
            "{:?} let the pedal go",
            release.message
        );
    }

    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.refuse_live(&control(0, 64, 0));
    assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
    pedals.refuse_live(&control(0, 64, 0));
    assert!(
        !pedals.owes_live_lifts(),
        "the owed lift the instrument received let the pedal go"
    );
}

#[test]
fn a_discarded_press_or_all_notes_off_owes_nothing() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&control(0, 64, 127));
    pedals.forget_queued_live();
    assert!(!pedals.owes_live_releases(), "a press claims nothing");

    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.queue_live(&control(0, CC_ALL_NOTES_OFF, 0));
    pedals.forget_queued_live();
    assert!(
        !pedals.owes_live_releases(),
        "All Notes Off would not have lifted the pedal"
    );
}

/// A bend the instrument receives settles its own channel's queued bend
/// and no other: one shed on another channel beside it is owed and paid.
#[test]
fn a_bend_delivered_on_one_channel_settles_no_other_channel() {
    let mut pedals = StoredPedals::default();
    pedals.queue_live(&bend(0, 12_000));
    pedals.queue_live(&bend(1, 3_000));
    pedals.confirm_queued_live(&[bend(0, 12_000)]);

    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![(1, MidiChannelMessage::PitchBend { value: 3_000 })],
        "channel 1's shed bend is owed; channel 0 owes nothing"
    );
    assert!(!pedals.owes_live_releases());
}

/// Reset All Controllers lets go of its own channel's pedals on the
/// instrument and no other's, so a refused lift on another channel is
/// still owed.
#[test]
fn a_reset_delivered_on_one_channel_leaves_another_channels_pedal_down() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(1, 64, 127));
    deliver_live(&mut pedals, control(0, CC_RESET_ALL_CONTROLLERS, 0));
    pedals.refuse_live(&control(1, 64, 0));

    assert_eq!(deliver_owed_live(&mut pedals), vec![(1, sustain_lift())]);
    assert!(!pedals.owes_live_releases());
}

#[test]
fn a_delivered_queue_owes_nothing_at_a_later_discard() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    deliver_live(&mut pedals, control(0, 64, 0));
    deliver_live(&mut pedals, bend(0, 12_000));
    pedals.forget_queued_live();
    assert!(!pedals.owes_live_releases());
}

/// The instrument has a pedal down from a stored press as surely as from
/// a live one, so the player's refused lift owes it a lift.
#[test]
fn a_refused_live_lift_owes_a_lift_for_a_pedal_a_stored_press_put_down() {
    let mut pedals = StoredPedals::default();
    pedals.track(&control(0, 64, 127));
    pedals.confirm_queued_live(&[control(0, 64, 127)]);
    pedals.refuse_live(&control(0, 64, 0));

    assert_eq!(deliver_owed_live(&mut pedals), vec![(0, sustain_lift())]);
}

/// The pedal follows the events in the order the instrument is handed
/// them: a lift then a press leaves it down, a press then a lift up.
#[test]
fn the_instrument_pedal_follows_the_last_event_it_was_handed() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.confirm_queued_live(&[control(0, 64, 0), control(0, 64, 127)]);
    pedals.refuse_live(&control(0, 64, 0));
    assert_eq!(
        deliver_owed_live(&mut pedals),
        vec![(0, sustain_lift())],
        "a lift then a press leaves the pedal down"
    );

    pedals.confirm_queued_live(&[control(0, 64, 127), control(0, 64, 0)]);
    pedals.refuse_live(&control(0, 64, 0));
    assert!(
        !pedals.owes_live_lifts(),
        "a press then a lift leaves the pedal up"
    );

    pedals.confirm_queued_live(&[control(0, 64, 127), control(0, CC_RESET_ALL_CONTROLLERS, 0)]);
    pedals.refuse_live(&control(0, 64, 0));
    assert!(
        !pedals.owes_live_lifts(),
        "Reset All Controllers lets the pedal go"
    );
}

/// A lift owed for a refused live lift, whose payment the buffer refuses,
/// and then the player presses that pedal again and the instrument takes
/// it. The instrument has the pedal down under the player's foot, so the
/// old lift is settled: paid now, it would lift the pedal the player holds.
#[test]
fn a_delivered_live_press_settles_the_lift_owed_for_that_pedal() {
    let mut pedals = StoredPedals::default();
    deliver_live(&mut pedals, control(0, 64, 127));
    pedals.refuse_live(&control(0, 64, 0));
    assert!(!pedals.pay_owed_live_releases(|_| false));

    deliver_live(&mut pedals, control(0, 64, 127));

    assert!(
        pay_owed_live(&mut pedals).is_empty(),
        "no lift under the player's foot"
    );
    assert!(!pedals.owes_live_lifts());
}

/// A pedal, bend or channel mode message off the sixteen MIDI channels
/// names no channel the ledger holds: it moves nothing and owes nothing.
#[test]
fn a_message_off_the_sixteen_channels_moves_nothing() {
    let mut pedals = StoredPedals::default();
    for channel in [-1, 16, i16::MAX] {
        let press = control(channel, 64, 127);
        pedals.track(&press);
        pedals.queue_live(&press);
        pedals.queue_live(&bend(channel, 12_000));
        pedals.queue_live(&control(channel, CC_RESET_ALL_CONTROLLERS, 0));
        pedals.confirm_queued_live(&[press]);
        pedals.refuse_live(&control(channel, 64, 0));
        pedals.refuse_live(&bend(channel, 3_000));
    }
    pedals.owe_lifts();

    assert!(lifts(&mut pedals).is_empty());
    assert!(!pedals.owes_live_releases());
    assert_eq!(pedals, StoredPedals::default());
}

/// A Reset All Controllers the instrument receives lets go of every pedal
/// it has down on the channel, so a refused lift owes none of them.
#[test]
fn a_received_reset_lets_every_pedal_of_the_last_channel_go() {
    let mut pedals = StoredPedals::default();
    deliver_all_pedal_presses_on_last_channel(&mut pedals);
    pedals.confirm_queued_live(&[control(LAST_CHANNEL, CC_RESET_ALL_CONTROLLERS, 0)]);
    for controller in ALL_PEDALS {
        pedals.refuse_live(&control(LAST_CHANNEL, controller, 0));
    }

    assert!(!pedals.owes_live_lifts());
}

/// A lift the instrument received lets its own pedal go, so a later
/// refused lift of that pedal owes nothing.
#[test]
fn a_received_lift_lets_its_own_pedal_go_for_each_pedal_and_channel() {
    for_each_pedal_and_channel(|controller, channel, label| {
        let mut pedals = StoredPedals::default();
        deliver_live(&mut pedals, control(channel, controller, 127));
        deliver_live(&mut pedals, control(channel, controller, 0));
        pedals.refuse_live(&control(channel, controller, 0));

        assert!(!pedals.owes_live_lifts(), "{label}: the pedal was up");
    });
}
