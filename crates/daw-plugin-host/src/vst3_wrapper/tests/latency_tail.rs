//! Latency reporting and declared processing tails.

use super::*;

// ── Latency ─────────────────────────────────────────────────────────────

/// VST3 only defines `getLatencySamples` for a component that is active and set
/// up. A plugin that changed its latency has to be taken through the full cycle
/// first, or the value read is the one it has already abandoned.
#[test]
fn a_latency_change_reactivates_the_plugin_before_the_new_value_is_read() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    render(&mut wrapper, 1.0, 8);
    let setups_before = state.setup_calls.load(Ordering::Acquire);

    state.declare_latency(512);
    let reported = wrapper
        .poll_latency_change()
        .expect("the reactivation succeeds");

    assert_eq!(reported, Some(512));
    assert!(
        state.setup_calls.load(Ordering::Acquire) > setups_before,
        "the plugin was re-read without being re-set-up"
    );
    assert!(state.active.load(Ordering::Acquire), "left deactivated");
    assert_eq!(wrapper.latency_samples(), 512);
}

/// Nothing was flagged, so nothing is re-read: a poll that reactivates on every
/// call would deactivate a plugin mid-session for no reason.
#[test]
fn a_poll_with_no_flag_leaves_the_plugin_alone() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);
    let setups_before = state.setup_calls.load(Ordering::Acquire);

    assert!(matches!(wrapper.poll_latency_change(), Ok(None)));
    assert_eq!(state.setup_calls.load(Ordering::Acquire), setups_before);
}

/// A latency reported in frames means nothing without the rate it was measured
/// at, and that rate is known here and nowhere upstream.
#[test]
fn latency_converts_to_milliseconds_at_the_activation_rate() {
    let state = FakeState::new();
    state.latency.store(480, Ordering::Release);
    let wrapper = load(&state, COMBINED_CID);

    assert!((wrapper.latency_ms() - 10.0).abs() < 1e-9);
}

// ── Tail ────────────────────────────────────────────────────────────────

/// The plugin's own answer, asked through `IAudioProcessor::getTailSamples`. A
/// host that never asks reports every reverb as having no tail at all.
#[test]
fn the_declared_tail_is_read_from_the_processor() {
    let state = FakeState::new();
    state.tail.store(96_000, Ordering::Release);
    let wrapper = load(&state, COMBINED_CID);

    assert_eq!(wrapper.tail_samples(), 96_000);
}

/// `kNoTail` is zero, and it is what a plugin that adds nothing after its input
/// reports. Pinned so the absent case cannot drift into a sentinel.
#[test]
fn a_plugin_declaring_no_tail_reports_zero() {
    let state = FakeState::new();
    let wrapper = load(&state, COMBINED_CID);

    assert_eq!(wrapper.tail_samples(), 0);
}

/// VST3 carries no tail-changed callback, so nothing is ever pending on this
/// backend — the host asks, the plugin answers, and there is no flag between
/// them to consume.
#[test]
fn a_vst3_plugin_never_has_a_tail_change_pending() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    assert_eq!(wrapper.take_tail_change(), None);
}
