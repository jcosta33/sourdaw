//! Processing state, transport, process status and steady time.

use super::support::*;
use super::*;

// ── Processing-state thread affinity + transport forwarding ─────────
//
// CLAP annotates `start_processing`/`stop_processing` `[audio-thread]`.
// These tests pin the transition to the audio path and prove the
// off-audio-thread fallback is a counted exception, not the norm.

#[test]
fn activation_does_not_start_processing_off_the_audio_thread() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    reset_processing_counters();
    let plugin = counting_plugin_ptr();

    // SAFETY: a leaked, never-activated stub instance.
    let activated = unsafe { activate_plugin(plugin, 48_000.0) };

    assert!(activated, "the stub activates successfully");
    assert_eq!(
        STUB_START_CALLS.load(Ordering::Relaxed),
        0,
        "CLAP marks start_processing [audio-thread]; the loader thread must not call it"
    );
}

#[test]
fn the_first_audio_block_starts_processing_exactly_once() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    reset_processing_counters();
    let mut wrapper = stub_wrapper(counting_plugin_ptr());

    assert_eq!(
        STUB_START_CALLS.load(Ordering::Relaxed),
        0,
        "constructing the wrapper starts nothing"
    );

    process_one_block(&mut wrapper);
    assert_eq!(
        STUB_START_CALLS.load(Ordering::Relaxed),
        1,
        "the first block on the audio thread performs the start transition"
    );

    process_one_block(&mut wrapper);
    assert_eq!(
        STUB_START_CALLS.load(Ordering::Relaxed),
        1,
        "a plugin already processing is not restarted every block"
    );
}

#[test]
fn a_requested_stop_is_performed_by_the_next_audio_block_not_by_the_requester() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    reset_processing_counters();
    let mut wrapper = stub_wrapper(counting_plugin_ptr());
    process_one_block(&mut wrapper);

    let gate = wrapper.processing_gate();
    gate.request_stop();

    assert_eq!(
        STUB_STOP_CALLS.load(Ordering::Relaxed),
        0,
        "requesting a stop must not call stop_processing on the requesting thread"
    );
    assert!(
        !gate.has_stopped(),
        "the stop is not complete until the audio thread performs it"
    );

    process_one_block(&mut wrapper);

    assert_eq!(
        STUB_STOP_CALLS.load(Ordering::Relaxed),
        1,
        "the next audio block performs the stop transition"
    );
    assert!(gate.has_stopped(), "the audio thread acknowledges the stop");
    assert_eq!(
        gate.off_audio_thread_stops(),
        0,
        "no fallback was needed while the audio thread was still pumping"
    );
}

/// A refused start publishes out of service once; the start that later
/// succeeds raises the hint and publishes back in service once. A requested
/// stop after a refusal is not out of service.
#[test]
fn a_refused_start_that_later_succeeds_is_published_back_in_service_once() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    let _service = service_change_hint_test_guard();
    reset_processing_counters();
    STUB_START_ACCEPTS.store(false, Ordering::Relaxed);
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing_refusing);
    plugin.stop_processing = Some(stub_stop_processing_counting);
    plugin.process = Some(stub_process_capturing);
    let mut wrapper = stub_wrapper(Box::into_raw(Box::new(plugin)) as *const clap_plugin);
    crate::traits::take_pending_service_change_signal();

    process_one_block(&mut wrapper);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
    assert_eq!(wrapper.take_service_change(), None);
    crate::traits::take_pending_service_change_signal();

    STUB_START_ACCEPTS.store(true, Ordering::Relaxed);
    process_one_block(&mut wrapper);
    assert!(
        crate::traits::take_pending_service_change_signal(),
        "the start that succeeds after a refusal raises the service hint"
    );
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    assert_eq!(wrapper.take_service_change(), None);
    STUB_START_ACCEPTS.store(false, Ordering::Relaxed);
}

/// Repeated refused blocks within one episode raise the service hint only
/// once, even after the first block's hint and change have been consumed.
#[test]
fn repeated_refused_blocks_within_one_episode_raise_the_service_hint_once() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    reset_processing_counters();
    STUB_START_ACCEPTS.store(false, Ordering::Relaxed);
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing_refusing);
    plugin.stop_processing = Some(stub_stop_processing_counting);
    plugin.process = Some(stub_process_capturing);
    let mut wrapper = stub_wrapper(Box::into_raw(Box::new(plugin)) as *const clap_plugin);
    crate::traits::take_pending_service_change_signal();

    process_one_block(&mut wrapper);
    assert!(
        crate::traits::take_pending_service_change_signal(),
        "the first refused block raises the service hint"
    );
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));

    process_one_block(&mut wrapper);
    assert!(
        !crate::traits::take_pending_service_change_signal(),
        "a repeated refused block in the same episode does not raise the service hint again"
    );
    assert_eq!(wrapper.take_service_change(), None);
}

/// A refusal after a recovery without a host stop (via latency reactivation,
/// which requests a fresh start without clearing `start_refusal_signalled`)
/// raises the service hint and publishes out of service again. The
/// repeated-block hint check lives in
/// `repeated_refused_blocks_within_one_episode_raise_the_service_hint_once`.
#[test]
fn a_second_refusal_after_a_recovery_is_published_once_more() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    let _service = service_change_hint_test_guard();
    reset_processing_counters();
    STUB_START_ACCEPTS.store(false, Ordering::Relaxed);
    // SAFETY: as above.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing_refusing);
    plugin.stop_processing = Some(stub_stop_processing_counting);
    plugin.process = Some(stub_process_capturing);
    let mut wrapper = stub_wrapper(Box::into_raw(Box::new(plugin)) as *const clap_plugin);
    crate::traits::take_pending_service_change_signal();

    process_one_block(&mut wrapper);
    assert!(crate::traits::take_pending_service_change_signal());
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));

    STUB_START_ACCEPTS.store(true, Ordering::Relaxed);
    process_one_block(&mut wrapper);
    assert!(crate::traits::take_pending_service_change_signal());
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );

    wrapper
        .reactivate_for_latency()
        .expect("reactivation should succeed");
    assert!(
        !crate::traits::take_pending_service_change_signal(),
        "reactivation without a host stop block does not raise the service hint"
    );
    STUB_START_ACCEPTS.store(false, Ordering::Relaxed);
    process_one_block(&mut wrapper);

    assert!(
        crate::traits::take_pending_service_change_signal(),
        "a refusal after a no-stop recovery raises the service hint again"
    );
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
    assert_eq!(wrapper.take_service_change(), None);
}

/// A stop the host requests after a refusal retracts the out-of-service
/// line: the stop raises the hint, so the later start the plugin accepts has
/// nothing left to publish.
#[test]
fn a_stop_after_a_refusal_publishes_the_recovery() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    let _service = service_change_hint_test_guard();
    reset_processing_counters();
    STUB_START_ACCEPTS.store(false, Ordering::Relaxed);
    // SAFETY: as above.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing_refusing);
    plugin.stop_processing = Some(stub_stop_processing_counting);
    plugin.process = Some(stub_process_capturing);
    let mut wrapper = stub_wrapper(Box::into_raw(Box::new(plugin)) as *const clap_plugin);
    crate::traits::take_pending_service_change_signal();

    process_one_block(&mut wrapper);
    let refused_hint = crate::traits::take_pending_service_change_signal();
    let refused_change = wrapper.take_service_change();

    wrapper.processing_gate().request_stop();
    process_one_block(&mut wrapper);
    STUB_START_ACCEPTS.store(true, Ordering::Relaxed);
    wrapper.processing_gate().request_start();
    process_one_block(&mut wrapper);
    STUB_START_ACCEPTS.store(false, Ordering::Relaxed);

    assert!(refused_hint);
    assert!(matches!(
        refused_change,
        Some(ServiceChange::OutOfService { .. })
    ));
    assert!(
        crate::traits::take_pending_service_change_signal(),
        "the stop after a refusal raises the service hint"
    );
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    assert_eq!(wrapper.take_service_change(), None);
}

/// A start the host asks for again after a recovery and a stop is not a
/// refusal until a block has tried it, though the earlier refusal still
/// counts for an offline print.
#[test]
fn a_restart_after_a_recovered_refusal_is_not_out_of_service_before_its_first_block() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    let _service = service_change_hint_test_guard();
    reset_processing_counters();
    STUB_START_ACCEPTS.store(false, Ordering::Relaxed);
    // SAFETY: as above.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing_refusing);
    plugin.stop_processing = Some(stub_stop_processing_counting);
    plugin.process = Some(stub_process_capturing);
    let mut wrapper = stub_wrapper(Box::into_raw(Box::new(plugin)) as *const clap_plugin);

    process_one_block(&mut wrapper);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
    STUB_START_ACCEPTS.store(true, Ordering::Relaxed);
    process_one_block(&mut wrapper);
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    wrapper.processing_gate().request_stop();
    process_one_block(&mut wrapper);
    wrapper.processing_gate().request_start();

    assert_eq!(
        wrapper.take_service_change(),
        None,
        "no block has tried the new start"
    );
    assert!(crate::traits::HostedPluginRuntime::has_passed_a_block_unprocessed(&wrapper));

    STUB_START_ACCEPTS.store(false, Ordering::Relaxed);
    process_one_block(&mut wrapper);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
}

/// A check made while a refused plugin is stopped retracts the refusal, so
/// a refusal of the next start is news again.
#[test]
fn a_refusal_after_a_check_during_the_stop_is_published_again() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    let _service = service_change_hint_test_guard();
    reset_processing_counters();
    STUB_START_ACCEPTS.store(false, Ordering::Relaxed);
    // SAFETY: as above.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing_refusing);
    plugin.stop_processing = Some(stub_stop_processing_counting);
    plugin.process = Some(stub_process_capturing);
    let mut wrapper = stub_wrapper(Box::into_raw(Box::new(plugin)) as *const clap_plugin);

    process_one_block(&mut wrapper);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
    wrapper.processing_gate().request_stop();
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
    wrapper.processing_gate().request_start();
    crate::traits::take_pending_service_change_signal();
    process_one_block(&mut wrapper);

    assert!(
        crate::traits::take_pending_service_change_signal(),
        "the second refusal raises the service hint"
    );
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));
}

/// A stop requested after a refusal leaves the plugin unprocessed, which is
/// not the host taking it out of service.
#[test]
fn a_requested_stop_after_a_refused_start_is_not_out_of_service() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    let _service = service_change_hint_test_guard();
    reset_processing_counters();
    STUB_START_ACCEPTS.store(false, Ordering::Relaxed);
    // SAFETY: as above.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing_refusing);
    plugin.stop_processing = Some(stub_stop_processing_counting);
    plugin.process = Some(stub_process_capturing);
    let mut wrapper = stub_wrapper(Box::into_raw(Box::new(plugin)) as *const clap_plugin);

    process_one_block(&mut wrapper);
    assert!(matches!(
        wrapper.take_service_change(),
        Some(ServiceChange::OutOfService { .. })
    ));

    wrapper.processing_gate().request_stop();
    assert_eq!(
        wrapper.take_service_change(),
        Some(ServiceChange::BackInService)
    );
}

/// A plugin that answers `start_processing` with false is taken out of
/// service by the block that finds it so: the audio thread raises the
/// service hint on that transition, and the control path then publishes the
/// reason once.
#[test]
fn a_plugin_refusing_to_start_processing_raises_the_service_hint_and_is_published_once() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    let _service = service_change_hint_test_guard();
    reset_processing_counters();
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing_refusing);
    plugin.stop_processing = Some(stub_stop_processing_counting);
    plugin.process = Some(stub_process_capturing);
    let mut wrapper = stub_wrapper(Box::into_raw(Box::new(plugin)) as *const clap_plugin);
    crate::traits::take_pending_service_change_signal();

    process_one_block(&mut wrapper);

    assert!(
        crate::traits::take_pending_service_change_signal(),
        "the refused start raises the service hint"
    );
    process_one_block(&mut wrapper);
    assert!(
        !crate::traits::take_pending_service_change_signal(),
        "a refusal already latched raises nothing again"
    );
    let Some(ServiceChange::OutOfService { reason }) = wrapper.take_service_change() else {
        panic!("a refused start is published as out of service");
    };
    assert_eq!(
        reason,
        "it refused to start processing; its blocks pass through unprocessed"
    );
    assert_eq!(wrapper.take_service_change(), None);
}

/// The claim the rest of this section only approximates: both transitions
/// happen on the thread that runs `process`, and on no other. Ordering tests
/// cannot separate "the audio thread did it" from "the control thread did it
/// at the right moment" — a thread id can, and a host that starts processing
/// from its loader or stops it from its control path fails here by identity
/// even if every call count is correct.
#[test]
fn both_processing_transitions_run_on_the_thread_that_calls_process() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    reset_processing_counters();
    let control_thread = std::thread::current().id();
    let mut wrapper = stub_wrapper(counting_plugin_ptr());

    // The gate is the control thread's only handle on processing state.
    let gate = wrapper.processing_gate();

    // Block one, on the audio thread: this is where the start must happen.
    let first = std::thread::spawn(move || {
        let here = std::thread::current().id();
        process_one_block(&mut wrapper);
        (here, wrapper)
    });
    let (audio_thread_id, mut wrapper) = first.join().unwrap();

    // The stop is *requested here*, on the control thread, and deliberately
    // not while any block is running. A host that performs the transition in
    // the requester records `control_thread` against STOP_CALLER_THREAD.
    gate.request_stop();

    // Block two, on the audio thread again: this is where the stop must land.
    let second = std::thread::spawn(move || {
        let here = std::thread::current().id();
        process_one_block(&mut wrapper);
        (here, wrapper)
    });
    let (second_block_thread_id, wrapper) = second.join().unwrap();

    assert_ne!(
        audio_thread_id, control_thread,
        "the test is only meaningful if process actually ran off the control thread"
    );
    assert_eq!(
        *START_CALLER_THREAD.lock().unwrap(),
        Some(audio_thread_id),
        "start_processing is [audio-thread]: it must run on the thread that called process"
    );
    assert_eq!(
        *STOP_CALLER_THREAD.lock().unwrap(),
        Some(second_block_thread_id),
        "stop_processing is [audio-thread]: the block carries it out, not the requester"
    );
    assert_ne!(
        *STOP_CALLER_THREAD.lock().unwrap(),
        Some(control_thread),
        "the thread that requested the stop must never be the one that performed it"
    );
    assert_eq!(
        wrapper.processing_gate().off_audio_thread_stops(),
        0,
        "the audio thread was pumping, so no counted deviation was needed"
    );
}

#[test]
fn a_stop_the_audio_thread_never_performed_falls_back_and_is_counted() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    reset_processing_counters();
    let mut wrapper = stub_wrapper(counting_plugin_ptr());
    process_one_block(&mut wrapper);
    wrapper.processing_gate().request_stop();

    // The slot left the graph, so no further block will ever arrive.
    wrapper.force_stop_processing_off_audio_thread();

    assert_eq!(
        STUB_STOP_CALLS.load(Ordering::Relaxed),
        1,
        "the plugin is still stopped before deactivate, as CLAP requires"
    );
    assert_eq!(
        wrapper.processing_gate().off_audio_thread_stops(),
        1,
        "the spec deviation is counted rather than hidden"
    );
}

#[test]
fn a_plugin_that_never_processed_needs_no_stop_at_all() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    reset_processing_counters();
    let mut wrapper = stub_wrapper(counting_plugin_ptr());

    wrapper.force_stop_processing_off_audio_thread();

    assert_eq!(
        STUB_STOP_CALLS.load(Ordering::Relaxed),
        0,
        "start_processing never ran, so there is nothing to stop"
    );
    assert_eq!(
        wrapper.processing_gate().off_audio_thread_stops(),
        0,
        "skipping an unnecessary stop is not a spec deviation"
    );
}

#[test]
fn process_hands_the_plugin_no_transport_until_the_host_supplies_one() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    reset_processing_counters();
    let mut wrapper = stub_wrapper(counting_plugin_ptr());

    process_one_block(&mut wrapper);

    assert!(
        !captured_transport().present,
        "CLAP reads a null transport as 'host has no timeline', which is the truth here"
    );
}

#[test]
fn process_forwards_the_transport_the_host_supplied() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    reset_processing_counters();
    let mut wrapper = stub_wrapper(counting_plugin_ptr());

    wrapper.set_transport(HostTransport {
        tempo: 137.5,
        time_sig_num: 7,
        time_sig_denom: 8,
        is_playing: true,
        song_pos_beats: 2.5,
        song_pos_seconds: 1.25,
    });
    process_one_block(&mut wrapper);

    let transport = captured_transport();
    assert!(transport.present, "the plugin receives a transport struct");
    assert_eq!(transport.tempo, 137.5);
    assert_eq!((transport.tsig_num, transport.tsig_denom), (7, 8));
    assert_eq!(
        transport.song_pos_beats,
        (2.5 * CLAP_BEATTIME_FACTOR as f64) as i64,
        "beat position is carried in CLAP fixed point, not raw beats"
    );
    assert_eq!(
        transport.song_pos_seconds,
        (1.25 * CLAP_SECTIME_FACTOR as f64) as i64,
        "seconds position is carried in CLAP fixed point"
    );
    assert_eq!(
        transport.flags
            & (CLAP_TRANSPORT_HAS_TEMPO
                | CLAP_TRANSPORT_HAS_TIME_SIGNATURE
                | CLAP_TRANSPORT_HAS_BEATS_TIMELINE
                | CLAP_TRANSPORT_HAS_SECONDS_TIMELINE),
        CLAP_TRANSPORT_HAS_TEMPO
            | CLAP_TRANSPORT_HAS_TIME_SIGNATURE
            | CLAP_TRANSPORT_HAS_BEATS_TIMELINE
            | CLAP_TRANSPORT_HAS_SECONDS_TIMELINE,
        "every field the host actually fills is flagged as present"
    );
    assert_ne!(
        transport.flags & CLAP_TRANSPORT_IS_PLAYING,
        0,
        "a rolling transport reports as playing"
    );
}

#[test]
fn a_stopped_transport_clears_the_playing_flag_and_keeps_the_position() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    reset_processing_counters();
    let mut wrapper = stub_wrapper(counting_plugin_ptr());

    wrapper.set_transport(HostTransport {
        tempo: 90.0,
        time_sig_num: 3,
        time_sig_denom: 4,
        is_playing: false,
        song_pos_beats: 6.0,
        song_pos_seconds: 4.0,
    });
    process_one_block(&mut wrapper);

    let transport = captured_transport();
    assert_eq!(
        transport.flags & CLAP_TRANSPORT_IS_PLAYING,
        0,
        "a parked transport must not tell tempo-synced plugins to run"
    );
    assert_eq!(transport.tempo, 90.0);
    assert_eq!(
        transport.song_pos_beats,
        (6.0 * CLAP_BEATTIME_FACTOR as f64) as i64,
        "the parked playhead position is still reported"
    );
}

#[test]
fn a_transport_update_between_blocks_reaches_the_next_block() {
    let _guard = PROCESSING_TEST_LOCK.lock().unwrap();
    reset_processing_counters();
    let mut wrapper = stub_wrapper(counting_plugin_ptr());

    wrapper.set_transport(HostTransport {
        tempo: 120.0,
        time_sig_num: 4,
        time_sig_denom: 4,
        is_playing: true,
        song_pos_beats: 0.0,
        song_pos_seconds: 0.0,
    });
    process_one_block(&mut wrapper);
    assert_eq!(captured_transport().song_pos_beats, 0);

    wrapper.set_transport(HostTransport {
        tempo: 120.0,
        time_sig_num: 4,
        time_sig_denom: 4,
        is_playing: true,
        song_pos_beats: 1.0,
        song_pos_seconds: 0.5,
    });
    process_one_block(&mut wrapper);

    assert_eq!(
        captured_transport().song_pos_beats,
        CLAP_BEATTIME_FACTOR,
        "the playhead the host advanced is the one the plugin sees"
    );
}

// ── Process status ────────────────────────────────────────────────────
//
// CLAP's `process()` answers with a status, and `CLAP_PROCESS_ERROR` means
// "the plugin failed to process, and the output buffers are in an undefined
// state". A host that discards the answer plays those buffers.

/// ADR 0021 DG-003: a failed slot that has a dry input passes it, and
/// all-zero was rejected by name because a crashed EQ would mute the track.
/// The three sentinels tell the three wrong answers apart: the plugin's
/// undefined buffers, the previous block left standing, and silence.
#[test]
fn a_failed_effect_passes_its_dry_input_rather_than_the_undefined_output() {
    let _guard = STATUS_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    STUB_PROCESS_STATUS.store(CLAP_PROCESS_ERROR, Ordering::Relaxed);
    let mut wrapper = stub_wrapper_over(stereo_layout(), status_plugin_ptr());

    let (left, right) = process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

    assert_eq!(
        (left, right),
        (0.25, 0.5),
        "a failed effect keeps its slot open with the dry signal: neither \
             its undefined buffers nor the previous block may reach the bus"
    );
    assert!(
        wrapper.process_refused,
        "the failure is recorded for the control path to report"
    );
}

/// The other half of DG-003: an instrument has no dry input to pass, and
/// passing the engine's buffer would put whatever fed the slot on the bus.
#[test]
fn a_failed_instrument_falls_silent_because_it_has_no_dry_input() {
    let _guard = STATUS_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    STUB_PROCESS_STATUS.store(CLAP_PROCESS_ERROR, Ordering::Relaxed);
    let layout = AudioBusLayout::declared(&[], &[2]).expect("an output-only layout builds");
    let mut wrapper = stub_wrapper_over(layout, status_plugin_ptr());

    let (left, right) = process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

    assert_eq!(
        (left, right),
        (0.0, 0.0),
        "a generator with no input bus has no dry signal, so its failed \
             slot is silent rather than passing what was fed to it"
    );
    assert!(wrapper.process_refused);
}

/// DG-003 groups instruments with the effects that have no valid dry input,
/// and an instrument is what the plugin says it is rather than what its port
/// list implies. A synth that takes routed audio into its oscillators — the
/// Surge XT shape — declares an input port and still has no dry signal its
/// failed slot could honestly pass, so passing that routed signal out of a
/// synth slot at unity is the wrong answer twice over.
#[test]
fn a_failed_instrument_that_declares_an_input_port_still_falls_silent() {
    let _guard = STATUS_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    STUB_PROCESS_STATUS.store(CLAP_PROCESS_ERROR, Ordering::Relaxed);
    let plugin = status_plugin_ptr_with_features(&[INSTRUMENT_FEATURE]);
    let mut wrapper = stub_wrapper_over(stereo_layout(), plugin);

    let (left, right) = process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

    assert_eq!(
        (left, right),
        (0.0, 0.0),
        "a failed instrument is silent whatever it declared for input: not \
             its undefined buffers, not the previous block, and not the signal \
             that was routed into it"
    );
    assert!(wrapper.process_refused);
}

#[test]
fn every_other_status_is_a_success_whose_output_reaches_the_bus() {
    let _guard = STATUS_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    for status in [
        CLAP_PROCESS_CONTINUE,
        CLAP_PROCESS_CONTINUE_IF_NOT_QUIET,
        CLAP_PROCESS_TAIL,
        CLAP_PROCESS_SLEEP,
    ] {
        STUB_PROCESS_STATUS.store(status, Ordering::Relaxed);
        let mut wrapper = stub_wrapper_over(stereo_layout(), status_plugin_ptr());

        let (left, right) = process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

        assert_eq!(
            (left, right),
            (UNDEFINED_SAMPLE, UNDEFINED_SAMPLE),
            "status {status} is a success and its audio must play"
        );
        assert!(
            !wrapper.process_refused,
            "status {status} is not a failure and must not be recorded as one"
        );
    }
}

/// The portless path calls `process` for the output events a note effect
/// owes the host, so it has a status to read as well.
#[test]
fn a_portless_plugin_that_fails_records_it_and_still_passes_the_block() {
    let _guard = STATUS_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    STUB_PROCESS_STATUS.store(CLAP_PROCESS_ERROR, Ordering::Relaxed);
    let mut wrapper = stub_wrapper_over(AudioBusLayout::portless(), status_plugin_ptr());

    let (left, right) = process_block_over_stale_output(&mut wrapper, 0.25, 0.5);

    assert_eq!(
        (left, right),
        (0.25, 0.5),
        "a plugin with no audio ports produced no audio to invalidate, so \
             its slot still passes the block"
    );
    assert!(
        wrapper.process_refused,
        "the portless path reads the status too"
    );
}

/// A refused start is published to the slot once, naming the plugin and what
/// happens to its blocks. The wake is covered where the transition is
/// raised on the audio path and in `sourdaw-native`'s drain tick.
#[test]
fn a_refused_start_is_published_as_a_service_change_once() {
    let _guard = STATUS_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut wrapper = stub_wrapper_over(stereo_layout(), status_plugin_ptr());

    assert_eq!(wrapper.take_service_change(), None);

    wrapper.processing_start_refused = true;
    wrapper.start_refusal_signalled = true;
    wrapper.processing_gate().request_start();

    let Some(ServiceChange::OutOfService { reason }) = wrapper.take_service_change() else {
        panic!("a refused start is published as out of service");
    };
    assert_eq!(
        reason,
        "it refused to start processing; its blocks pass through unprocessed"
    );
    assert_eq!(wrapper.take_service_change(), None);
}

/// The audio thread may not print, so it latches the failure and raises the
/// process-wide hint the control path wakes on. Raised on the first failing
/// block and not again: the store is news, and a plugin failing every block
/// has no further news to deliver at block rate.
///
/// Reporting itself is driven by the recurring visit that reads this hint —
/// covered where that visit lives, in `sourdaw-native`.
#[test]
fn a_failed_block_latches_and_wakes_the_control_path_once() {
    let _guard = STATUS_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // Both backends raise the one process-wide hint, so the VST3 test that
    // reads it is held off while this one owns it.
    let _hint_guard = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    STUB_PROCESS_STATUS.store(CLAP_PROCESS_ERROR, Ordering::Relaxed);
    take_pending_process_refusal_signal();
    let mut wrapper = stub_wrapper_over(stereo_layout(), status_plugin_ptr());

    process_block_over_stale_output(&mut wrapper, 0.25, 0.5);
    assert!(
        !wrapper.process_refusal_reported,
        "the audio thread records the failure and reports nothing itself"
    );
    assert!(
        take_pending_process_refusal_signal(),
        "the first failing block wakes the control path"
    );

    process_block_over_stale_output(&mut wrapper, 0.25, 0.5);
    assert!(
        !take_pending_process_refusal_signal(),
        "a plugin already latched must not store to the hint on every block"
    );
}

// ── steady_time ──────────────────────────────────────────────────────
//
// CLAP: "a steady sample time counter … it must be monotonically increasing
// and coherent with the block sizes". `-1` means the host has none, which
// stops a plugin from placing anything on that clock.

#[test]
fn steady_time_advances_by_each_block_on_both_process_paths() {
    let _guard = STEADY_TIME_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    for (path, layout) in [
        ("portless", AudioBusLayout::portless()),
        ("ported", stereo_layout()),
    ] {
        take_captured_steady_times();
        let mut wrapper = stub_wrapper_over(layout, steady_time_plugin_ptr());

        process_one_block(&mut wrapper);
        process_one_block(&mut wrapper);
        process_one_block(&mut wrapper);

        assert_eq!(
            take_captured_steady_times(),
            vec![0, 8, 16],
            "the {path} path starts the activation's clock at zero and \
                 charges it the frames of each block it hands over"
        );
    }
}

/// The counter describes one activation. A plugin taken through a
/// deactivate/reactivate cycle is entitled to a clock that starts again,
/// and one carried across would place its first block eight frames in.
#[test]
fn steady_time_restarts_at_zero_after_a_reactivation() {
    let _guard = STEADY_TIME_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    take_captured_steady_times();
    let mut wrapper = stub_wrapper_over(stereo_layout(), steady_time_plugin_ptr());

    process_one_block(&mut wrapper);
    process_one_block(&mut wrapper);
    wrapper
        .reactivate_for_latency()
        .expect("the stub reactivates");
    process_one_block(&mut wrapper);

    assert_eq!(take_captured_steady_times(), vec![0, 8, 0]);
}
