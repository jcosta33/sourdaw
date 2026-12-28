//! Refused process calls and failed-slot block handling.

use super::*;

// ── Process refusal ─────────────────────────────────────────────────────

/// A processor answering anything but `kResultOk` wrote no output the host may
/// use, so the block passes through and the failure is latched. Latching alone
/// is not enough: the flag lives on the wrapper and nothing reads it on its own,
/// so the audio thread also raises the process-wide hint the recurring control
/// visit wakes on. Without that hint the refusal is recorded where no one looks.
#[test]
fn a_refused_block_latches_and_wakes_the_control_path() {
    let _guard = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    state.refuses_process.store(true, Ordering::Release);
    take_pending_process_refusal_signal();

    let rendered = render(&mut wrapper, 0.5, 64);

    assert_eq!(
        state.process_calls.load(Ordering::Acquire),
        1,
        "the block reached the processor, so its answer is what was read"
    );
    assert_eq!(
        rendered[0], 0.5,
        "a refused block passes dry rather than the scratch the plugin never wrote"
    );
    assert!(
        wrapper.process_refused,
        "the refusal is recorded for the control path to report"
    );
    assert!(
        take_pending_process_refusal_signal(),
        "the refusal wakes the control path, which is the only thread that may report it"
    );
}

/// The other leg of DG-003. This class differs from the effect above only in the
/// sub-categories its factory row publishes, so what changes the answer is the
/// plugin's own declaration and nothing else. A synth with audio routed into it
/// would otherwise emit that routed signal at unity out of a voice slot on
/// refusal — and the CLAP build of the same synth already falls silent.
#[test]
fn a_refused_instrument_falls_silent_rather_than_passing_what_was_routed_into_it() {
    let _guard = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = FakeState::new();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    state.refuses_process.store(true, Ordering::Release);
    take_pending_process_refusal_signal();

    let (left, right) = render_over_stale_output(&mut wrapper, 0.5, 64);

    assert_eq!(
        state.process_calls.load(Ordering::Acquire),
        1,
        "the block reached the processor, so its answer is what was read"
    );
    assert_eq!(
        (left[0], right[0]),
        (0.0, 0.0),
        "a failed instrument has no dry signal to pass, so its slot is silent \
         — neither the routed signal nor the previous block may reach the bus"
    );
    assert!(wrapper.process_refused);
    assert!(take_pending_process_refusal_signal());
}

/// The no-dry-input shape the sub-categories miss: a generator classed as an
/// effect — a test-tone declaring `Fx|Generator` — has no main input bus, so its
/// own declaration says it consumes no audio. Passing dry on refusal would emit
/// the routed node signal at unity out of a slot that takes none, and DG-003
/// puts an effect without a valid dry input at zero alongside the instruments.
#[test]
fn a_refused_effect_declaring_no_input_bus_falls_silent_rather_than_passing_dry() {
    let _guard = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = FakeState::with_buses(Vec::new(), vec![FakeBus::main(SpeakerArr::kStereo)]);
    let mut wrapper = load(&state, COMBINED_CID);

    // One accepted block first, so the negotiated layout is observed rather than
    // assumed: the host handed this plugin no input bus because the plugin
    // declared none.
    render(&mut wrapper, 0.5, 64);
    assert!(
        state.observed_inputs().is_empty(),
        "the plugin declared no audio input bus, so it was handed none"
    );

    state.refuses_process.store(true, Ordering::Release);
    take_pending_process_refusal_signal();

    let (left, right) = render_over_stale_output(&mut wrapper, 0.5, 64);

    assert_eq!(
        (left[0], right[0]),
        (0.0, 0.0),
        "a generator has no dry input to pass, so its refused slot is silent \
         — neither the routed signal nor the previous block may reach the bus"
    );
    assert!(wrapper.process_refused);
    assert!(take_pending_process_refusal_signal());
}
