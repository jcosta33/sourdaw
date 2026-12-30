use super::test_support::*;
use super::*;

#[test]
fn clearing_superseded_queued_lift_keeps_live_claim_on_empty_confirm() {
    let mut pedals = StoredPedals::default().with_channel_agnostic_pedals(true);
    let queued_lift = control(9, CC_SUSTAIN, 0);
    pedals.queue_live(&queued_lift);
    let live_press = control(0, CC_SUSTAIN, 127);

    assert!(pedals.apply_live_control(&live_press));
    pedals.clear_superseded_queued_state(&live_press, &[]);
    pedals.confirm_queued_live(&[]);

    assert_ne!(
        pedals.live[0] & 1,
        0,
        "stripped queued lift must not clear live[0] on confirm_queued_live(&[])"
    );
}

#[test]
fn clearing_superseded_queued_held_press_does_not_resurrect_phantom_live_claim() {
    let mut pedals = StoredPedals::default().with_channel_agnostic_pedals(true);
    let queued_held_press = control(9, CC_SUSTAIN, 32);
    pedals.queue_live(&queued_held_press);
    let live_lift = control(0, CC_SUSTAIN, 0);

    assert!(pedals.apply_live_control(&live_lift));
    pedals.clear_superseded_queued_state(&live_lift, &[]);
    pedals.confirm_queued_live(&[]);

    assert_eq!(
        pedals.live[0] & 1,
        0,
        "stripped queued held press must not resurrect a phantom live[0] on confirm_queued_live(&[])"
    );
}

#[test]
fn clearing_superseded_single_pedal_preserves_queued_cc121_flags() {
    let mut pedals = StoredPedals::default().with_channel_agnostic_pedals(true);
    let queued_reset = control(9, CC_RESET_ALL_CONTROLLERS, 0);
    pedals.queue_live(&queued_reset);
    let live_press = control(0, CC_SUSTAIN, 127);

    assert!(pedals.apply_live_control(&live_press));
    pedals.clear_superseded_queued_state(&live_press, &[queued_reset]);

    assert_ne!(
        pedals.queued_live_lift[0] & 1,
        0,
        "a remaining CC121 in pending_midi must keep its queued lift flags"
    );
}

#[test]
fn channel_agnostic_release_pedal_releases_live_pedal_from_another_channel() {
    let mut pedals = StoredPedals::default().with_channel_agnostic_pedals(true);
    assert!(pedals.apply_live_control(&control(0, CC_SUSTAIN, 127)));

    let released = pedals
        .release_pedal(9, 0)
        .expect("release_pedal(9, 0) must release live pedal folded onto bit 0");
    assert_eq!(released.channel, 9);
    assert_eq!(
        released.message,
        MidiChannelMessage::ControlChange {
            controller: CC_SUSTAIN,
            value: 0,
        }
    );
}

#[test]
fn channel_agnostic_cc121_clears_queued_bend_bits_on_other_channels() {
    let mut pedals = StoredPedals::default().with_channel_agnostic_pedals(true);
    let queued_reset = control(9, CC_RESET_ALL_CONTROLLERS, 0);
    pedals.queue_live(&queued_reset);
    let live_reset = control(0, CC_RESET_ALL_CONTROLLERS, 0);

    assert!(pedals.apply_live_control(&live_reset));
    pedals.clear_superseded_queued_state(&live_reset, &[]);
    pedals.confirm_queued_live(&[]);

    assert!(
        !pedals.owes_live_bends(),
        "stripped ch9 CC121 must not leave a queued/owed bend bit on ch9"
    );
}
