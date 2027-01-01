use super::super::*;
use super::note_on;
use crate::plugin_slot::TransportState;

#[test]
fn set_param_ordering_that_inverts_min_and_max_does_not_panic_on_the_next_note_on() {
    let mut scaler = VelocityScaler::default();
    // A UI or automation lane can send these independently: min pushed
    // above the current max is a routine sequence, not an edge case.
    scaler.set_param(MidiFxParam::MinVelocity, 100.0);
    scaler.set_param(MidiFxParam::MaxVelocity, 50.0);

    let mut events = MidiEventBuffer::new();
    assert!(events.try_push(note_on(60)));

    // i16::clamp panics when min > max; this must not panic on the RT path.
    scaler.process_midi(&mut events, &TransportState::default(), 48_000.0, 128);

    let processed = events.as_slice()[0];
    assert!(processed.velocity >= scaler.min.min(scaler.max));
    assert!(processed.velocity <= scaler.min.max(scaler.max));
}

#[test]
fn set_param_never_leaves_min_greater_than_max() {
    let mut scaler = VelocityScaler::default();
    scaler.set_param(MidiFxParam::MaxVelocity, 30.0);
    scaler.set_param(MidiFxParam::MinVelocity, 90.0);
    assert!(scaler.min <= scaler.max);

    scaler.set_param(MidiFxParam::MinVelocity, 10.0);
    scaler.set_param(MidiFxParam::MaxVelocity, 5.0);
    assert!(scaler.min <= scaler.max);
}
