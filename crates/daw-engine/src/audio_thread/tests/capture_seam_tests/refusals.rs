use super::*;

/// Starting the engine is not what opens the microphone. On macOS the
/// first input open is what raises the system permission prompt, and on a
/// Bluetooth headset it is what forces the hands-free profile the output
/// stream does not survive — neither belongs to a session that has only
/// been asked to play back.
#[test]
fn an_engine_that_starts_opens_no_input_device() {
    let _opens = counted_opens();
    let ready = pending_capture();

    let (handle, dropped_rx) = owner_thread_over::<CountedInput>(Some(ready.pending));
    drop(handle);
    wait_for_teardown(&dropped_rx);

    assert_eq!(
        OPENS_ATTEMPTED.load(Ordering::Relaxed),
        0,
        "an engine nobody asked for capture must not touch an input device"
    );
}

/// The ordering law, on the loop that now holds it: the handler that
/// opens an input runs on the owner thread, and that loop is reached only
/// once the stream factory returned a started output. An engine whose
/// output never started has no such loop, so it has no route to an input
/// device at all — the failed-build case needs no test of its own because
/// it cannot be expressed.
#[test]
fn a_started_output_is_what_lets_the_input_open() {
    let _opens = counted_opens();
    let mut ready = pending_capture();

    let (handle, dropped_rx) = owner_thread_over::<CountedInput>(Some(ready.pending));
    handle.request_capture_open();
    drop(handle);
    wait_for_teardown(&dropped_rx);

    assert_eq!(OPENS_ATTEMPTED.load(Ordering::Relaxed), 1);
    assert!(
        take_capture_feed(&mut ready.feed_rx).is_some(),
        "a started capture hands over a feed"
    );
}

/// Every consumer that registers asks, because the control side holds no
/// record of whether the input is already open. One open is what all of
/// those requests may cost.
#[test]
fn the_first_capture_request_opens_the_input_once() {
    let _opens = counted_opens();
    let ready = pending_capture();

    let (handle, dropped_rx) = owner_thread_over::<CountedInput>(Some(ready.pending));
    handle.request_capture_open();
    handle.request_capture_open();
    drop(handle);
    wait_for_teardown(&dropped_rx);

    assert_eq!(
        OPENS_ATTEMPTED.load(Ordering::Relaxed),
        1,
        "a second request must not open a second input stream"
    );
}

/// One attempt per engine, refusal included: the pending ends are spent
/// by the first request, so a machine with no microphone is asked once
/// however many consumers register. Reopening a refused input is the
/// business of a device change, which this engine answers by restarting.
#[test]
fn a_refused_open_is_not_retried_by_a_second_request() {
    let _opens = counted_opens();
    let ready = pending_capture();

    let (handle, dropped_rx) = owner_thread_over::<CountedAbsentInput>(Some(ready.pending));
    handle.request_capture_open();
    handle.request_capture_open();
    drop(handle);
    wait_for_teardown(&dropped_rx);

    assert_eq!(
        OPENS_ATTEMPTED.load(Ordering::Relaxed),
        1,
        "a refusal is one attempt, not one per request"
    );
    assert_eq!(
        StreamErrorKind::from_slot(ready.refusal_slot.load(Ordering::Relaxed)),
        Some(StreamErrorKind::DeviceNotAvailable),
        "the refusal is named once, in the slot the drain reads"
    );
}

/// A backend that panics inside the open — rather than returning a
/// refusal — must still be named in the slot the drain reads. A panic
/// unwinds past `capture_side`, which is the only place a normal refusal
/// gets stored, so `open_requested_capture` has to catch this one itself
/// or the registered consumer is left reading silence with no
/// `StreamError` event ever explaining why.
///
/// Mutation: drop the `store` on the `Err` arm in `open_requested_capture`
/// — the slot stays at its zero sentinel and this test goes red.
#[test]
fn a_panicking_open_is_reported_as_backend_specific() {
    let ready = pending_capture();
    let mut capture: Option<()> = None;
    let mut pending = Some(ready.pending);

    open_requested_capture::<PanickingInput>(&mut capture, &mut pending);

    assert!(
        capture.is_none(),
        "a panicking open must not leave a stream behind"
    );
    assert!(
        pending.as_ref().unwrap().capture_event_tx.is_none(),
        "one attempt is spent even when the open panics"
    );
    assert_eq!(
        StreamErrorKind::from_slot(ready.refusal_slot.load(Ordering::Relaxed)),
        Some(StreamErrorKind::BackendSpecific),
        "a panicking open is reported the way any other unnamed refusal is"
    );
}

/// A caller that asked for no capture gets none, and no input device is
/// touched however many requests arrive: handing over an event ring is
/// the whole of asking, and a caller that handed none leaves nothing
/// pending to open.
#[test]
fn a_caller_that_asked_for_no_capture_opens_no_input_device() {
    let _opens = counted_opens();

    let (handle, dropped_rx) = owner_thread_over::<CountedInput>(None);
    handle.request_capture_open();
    drop(handle);
    wait_for_teardown(&dropped_rx);

    assert_eq!(OPENS_ATTEMPTED.load(Ordering::Relaxed), 0);
}

/// A refused open is not a silent one: the seam names it, and the name
/// carries into the vocabulary every other device failure is reported in.
#[test]
fn a_refused_capture_open_names_what_refused() {
    let slot = new_input_latency_slot();
    let refusal = attach_capture::<AbsentInput>(
        ENGINE_RATE,
        None,
        error_sink(),
        slot,
        crate::retrospective::RetrospectiveWriter::inert(),
    )
    .err()
    .expect("a machine with no input device cannot open one");

    assert_eq!(refusal, InputOpenRefusal::NoDefaultInputDevice);
    assert_eq!(
        refusal.stream_error_kind(),
        StreamErrorKind::DeviceNotAvailable
    );
}

/// A refused open is not silent, but the event ring is no longer where
/// it is named: `capture_side` stores the refusal's kind into the
/// capture refusal slot instead, because `attach_capture`'s `on_error`
/// cannot be trusted un-consumed once a refusal can also come from
/// `open.start` (see `attach_capture`'s doc). Nothing crosses the ring
/// for either refusal route. Mutation: delete the
/// `capture_refusal_slot.store(refusal.stream_error_kind().to_slot(),
/// Ordering::Relaxed)` call in `capture_side`'s open-refusal branch —
/// the slot then reads zero and this goes red.
#[test]
fn a_refused_capture_open_stores_device_not_available_and_crosses_no_event() {
    let slot = new_input_latency_slot();
    let refusal_slot = new_capture_refusal_slot();
    let (tx, mut rx) = engine_event_channel();
    let (mut feed_tx, _feed_rx) = feed_channel();

    let capture = capture_side(
        attach_capture::<AbsentInput>(
            ENGINE_RATE,
            None,
            super::stream::stream_error_sink(StreamSide::Input, tx, new_output_stream_fault_slot()),
            Arc::clone(&slot),
            crate::retrospective::RetrospectiveWriter::inert(),
        ),
        &mut feed_tx,
        &slot,
        &refusal_slot,
    );

    assert!(capture.is_none(), "no input device means no capture side");
    assert_eq!(
        StreamErrorKind::from_slot(refusal_slot.load(Ordering::Relaxed)),
        Some(StreamErrorKind::DeviceNotAvailable)
    );
    assert!(
        rx.pop().is_err(),
        "no refusal crosses the event ring; the slot is the whole report"
    );
}

#[test]
fn a_mismatched_capture_rate_refuses_before_start() {
    struct MismatchedRateInput;

    impl InputBackend for MismatchedRateInput {
        type Open = BusyStartOpen;

        fn open_default_input(request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
            let mut opened = PresentInput::open_default_input(request)?;
            opened.0.sample_rate = 44_100.0;
            Ok(BusyStartOpen(opened))
        }
    }

    let attempt = attach_capture::<MismatchedRateInput>(
        ENGINE_RATE,
        None,
        error_sink(),
        new_input_latency_slot(),
        crate::retrospective::RetrospectiveWriter::inert(),
    );

    assert_eq!(
        attempt.err(),
        Some(InputOpenRefusal::SampleRateMismatch {
            device_hz: 44_100,
            engine_hz: 48_000,
        }),
        "a mismatched device must refuse before its start can report DeviceBusy"
    );
}

/// A start-route refusal is stored exactly like an open-route one:
/// `capture_side` does not, and does not need to, distinguish which
/// route produced the `Err` it was handed. Mutation: delete the
/// `capture_refusal_slot.store(refusal.stream_error_kind().to_slot(),
/// Ordering::Relaxed)` call in `capture_side`'s open-refusal branch —
/// this goes red.
#[test]
fn a_start_refusal_stores_device_busy_and_leaves_no_latency() {
    let slot = new_input_latency_slot();
    let refusal_slot = new_capture_refusal_slot();
    let (mut feed_tx, _feed_rx) = feed_channel();

    let capture = capture_side(
        attach_capture::<BusyStartInput>(
            ENGINE_RATE,
            None,
            error_sink(),
            Arc::clone(&slot),
            crate::retrospective::RetrospectiveWriter::inert(),
        ),
        &mut feed_tx,
        &slot,
        &refusal_slot,
    );

    assert!(capture.is_none(), "a start refusal yields no capture side");
    assert_eq!(
        slot.load(Ordering::Relaxed),
        0,
        "a refused start publishes no latency to compensate"
    );
    assert_eq!(
        StreamErrorKind::from_slot(refusal_slot.load(Ordering::Relaxed)),
        Some(StreamErrorKind::DeviceBusy)
    );
}

/// The capture stream's error sink reports as the input side. Reporting a
/// microphone that vanished as an output failure is the reading this
/// tagging exists to prevent.
#[test]
fn the_capture_error_sink_reports_on_the_input_side() {
    let (tx, mut rx) = engine_event_channel();
    let mut sink =
        super::stream::stream_error_sink(StreamSide::Input, tx, new_output_stream_fault_slot());

    sink(StreamErrorKind::Xrun);

    assert_eq!(
        rx.pop(),
        Ok(EngineEvent::StreamError {
            side: StreamSide::Input,
            kind: StreamErrorKind::Xrun
        })
    );
}

/// The Bluetooth-headset failure this slice exists for: the output
/// stream reports more than once on its way down — WASAPI reports
/// `DeviceNotAvailable` and then `DeviceChanged` on a recovery — and the
/// slot must read the newest report, the one that still describes the
/// stream, while every report still crosses the event ring. Mutation:
/// swap the sink's `store` for `compare_exchange(0, ..)` — this goes red
/// because the first report would then survive instead of the second.
#[test]
fn an_output_fault_is_stored_last_wins() {
    let (tx, mut rx) = engine_event_channel();
    let slot = new_output_stream_fault_slot();
    let mut sink = super::stream::stream_error_sink(StreamSide::Output, tx, Arc::clone(&slot));

    sink(StreamErrorKind::DeviceNotAvailable);
    sink(StreamErrorKind::DeviceChanged);

    assert_eq!(
        StreamErrorKind::from_slot(slot.load(Ordering::Relaxed)),
        Some(StreamErrorKind::DeviceChanged),
        "the newest report must survive an older one"
    );
    assert_eq!(
        rx.pop(),
        Ok(EngineEvent::StreamError {
            side: StreamSide::Output,
            kind: StreamErrorKind::DeviceNotAvailable
        }),
        "both reports must still cross the event ring"
    );
    assert_eq!(
        rx.pop(),
        Ok(EngineEvent::StreamError {
            side: StreamSide::Output,
            kind: StreamErrorKind::DeviceChanged
        })
    );
}

/// An xrun is a report from a stream that keeps running, so it must not
/// be read as a fault worth recording.
#[test]
fn an_output_xrun_records_no_fault() {
    let (tx, _rx) = engine_event_channel();
    let slot = new_output_stream_fault_slot();
    let mut sink = super::stream::stream_error_sink(StreamSide::Output, tx, Arc::clone(&slot));

    sink(StreamErrorKind::Xrun);

    assert_eq!(
        slot.load(Ordering::Relaxed),
        0,
        "an xrun does not end the stream it was reported on"
    );
}

/// A lost capture stream costs the take being recorded, not the engine's
/// ability to render, so it must never be mistaken for an output fault —
/// the one condition that stops a batch from applying.
#[test]
fn an_input_stream_invalidation_records_no_output_fault() {
    let (tx, mut rx) = engine_event_channel();
    let slot = new_output_stream_fault_slot();
    let mut sink = super::stream::stream_error_sink(StreamSide::Input, tx, Arc::clone(&slot));

    sink(StreamErrorKind::StreamInvalidated);

    assert_eq!(slot.load(Ordering::Relaxed), 0);
    assert_eq!(
        rx.pop(),
        Ok(EngineEvent::StreamError {
            side: StreamSide::Input,
            kind: StreamErrorKind::StreamInvalidated
        })
    );
}
