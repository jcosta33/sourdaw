//! Connection-point message deferral.

use super::*;

// ── Connection-point messages ───────────────────────────────────────────

/// A component reports to its controller from whatever thread it happens to be
/// on. Delivering that straight to the peer runs controller code there — the
/// classic case being a meter level raised inside `process`, which would run the
/// editor on the audio thread. The host parks it and hands it over itself.
#[test]
fn a_message_raised_off_the_control_path_is_delivered_on_it() {
    let state = FakeState::new();
    let wrapper = load(&state, SPLIT_COMPONENT_CID);

    let sender = Arc::clone(&state);
    let raising_thread = std::thread::spawn(move || {
        assert_eq!(sender.send_from_component("sourdaw.meter"), kResultOk);
        std::thread::current().id()
    })
    .join()
    .expect("the raising thread finished");

    assert!(
        state.controller_notifications().is_empty(),
        "the controller ran on the thread that raised the message"
    );

    wrapper.deliver_deferred_messages();

    let delivered = state.controller_notifications();
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].0, "sourdaw.meter");
    assert_ne!(
        delivered[0].1, raising_thread,
        "the message was delivered on the thread that raised it"
    );
    assert_eq!(delivered[0].1, std::thread::current().id());

    wrapper.deliver_deferred_messages();

    assert_eq!(
        state.controller_notifications().len(),
        1,
        "a delivered message was left in the queue and delivered again"
    );
}
