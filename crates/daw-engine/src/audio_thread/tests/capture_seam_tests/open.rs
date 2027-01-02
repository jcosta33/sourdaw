use super::*;

/// A refusal costs the capture side and nothing else: it has no failure
/// channel back to the caller, so a stream build that reaches it cannot be
/// stopped by a machine with no microphone.
#[test]
fn a_refused_capture_open_yields_no_capture_side_and_no_latency() {
    let slot = new_input_latency_slot();
    let refusal_slot = new_capture_refusal_slot();
    let (mut feed_tx, mut feed_rx) = feed_channel();

    let capture = capture_side(
        attach_capture::<AbsentInput>(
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

    assert!(capture.is_none(), "no input device means no capture side");
    assert!(
        take_capture_feed(&mut feed_rx).is_none(),
        "a renderer must not be handed a feed no device is writing"
    );
    assert_eq!(
        slot.load(Ordering::Relaxed),
        0,
        "an absent capture publishes no latency to compensate"
    );
}

/// The handoff itself: a feed reaches the renderer's slot, and its reader
/// is the one the device that just started is writing into.
#[test]
fn an_opened_capture_hands_the_renderer_the_feed_its_device_writes() {
    let slot = new_input_latency_slot();
    let refusal_slot = new_capture_refusal_slot();
    let (mut feed_tx, mut feed_rx) = feed_channel();

    let stream = capture_side(
        attach_capture::<PresentInput>(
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

    assert!(stream.is_some(), "a present input device opens");
    let mut feed = take_capture_feed(&mut feed_rx).expect("the renderer's slot holds the feed");
    assert!(
        feed.serve(RENDER_READ),
        "the blocks the device delivered carry the ring past its target"
    );
}

/// Rapid reopen may supersede a feed before the renderer ever adopts it.
/// That is an ownership handoff, never a device refusal.
#[test]
fn a_new_feed_supersedes_a_queued_feed_without_refusing_capture() {
    let slot = new_input_latency_slot();
    let refusal_slot = new_capture_refusal_slot();
    let (mut feed_tx, mut feed_rx) = feed_channel();
    let (_taken, feed) = attach_capture::<PresentInput>(
        ENGINE_RATE,
        None,
        error_sink(),
        Arc::clone(&slot),
        crate::retrospective::RetrospectiveWriter::inert(),
    )
    .expect("a present input device opens");
    feed_tx.write(Some(feed));

    let stream = capture_side(
        attach_capture::<PresentInput>(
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

    assert!(
        stream.is_some(),
        "queued older feed cannot refuse a fresh period"
    );
    assert_eq!(refusal_slot.load(Ordering::Relaxed), 0);
    assert!(take_capture_feed(&mut feed_rx).is_some());
}

/// The figure the control side reads describes the cadence the stream
/// runs, and it appears when the ring settles rather than when it opens.
/// A device advertising 4096 while delivering 512 would otherwise publish
/// eight times the delay a take actually suffered.
#[test]
fn an_opened_capture_publishes_the_latency_its_ring_settles_at() {
    let slot = new_input_latency_slot();
    let refusal_slot = new_capture_refusal_slot();
    let (mut feed_tx, mut feed_rx) = feed_channel();

    capture_side(
        attach_capture::<PresentInput>(
            ENGINE_RATE,
            None,
            error_sink(),
            Arc::clone(&slot),
            crate::retrospective::RetrospectiveWriter::inert(),
        ),
        &mut feed_tx,
        &slot,
        &refusal_slot,
    )
    .expect("a present input device opens");
    let mut feed = take_capture_feed(&mut feed_rx).expect("the renderer's slot holds the feed");

    assert_eq!(
        slot.load(Ordering::Relaxed),
        0,
        "an open that has not settled has no figure to publish"
    );

    assert!(
        feed.serve(RENDER_READ),
        "the blocks the device delivered carry the ring past its target"
    );

    assert_eq!(
        slot.load(Ordering::Relaxed),
        DELIVERED_BLOCK + target_depth_frames(DELIVERED_BLOCK, RENDER_READ)
    );
    assert!(
        slot.load(Ordering::Relaxed)
            < ADVERTISED_CEILING + target_depth_frames(ADVERTISED_CEILING, RENDER_READ),
        "the advertised ceiling must not be what the figure is built from"
    );
}

#[test]
fn last_capture_consumer_closes_and_reopens_input() {
    let _opens = counted_opens();
    let (mut engine, mut feeds, _commands) = lifecycle_engine(false);
    engine.register_capture_consumer(7).unwrap();
    owner_settled(&engine);
    let mut first = take_capture_feed(&mut feeds).expect("first period feed");
    assert!(first.serve(RENDER_READ));
    assert_eq!(first.left[0], 1.0);
    assert!(engine.input_latency_frames() > 0);
    engine.unregister_capture_consumer(7).unwrap();
    owner_settled(&engine);
    assert_eq!(
        INPUT_DROPS.load(Ordering::SeqCst),
        1,
        "last release drops input"
    );
    assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0, "output stays alive");
    assert_eq!(engine.input_latency_frames(), 0);
    engine.register_capture_consumer(8).unwrap();
    owner_settled(&engine);
    assert_eq!(OPENS_ATTEMPTED.load(Ordering::SeqCst), 2);
    let mut second = take_capture_feed(&mut feeds).expect("fresh second period feed");
    assert!(second.serve(RENDER_READ));
    assert_eq!(second.left[0], 2.0);
    assert!(engine.input_latency_frames() > 0);
    assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0);
}
#[test]
fn second_capture_open_refusal_drains_once() {
    let _opens = counted_opens();
    let (mut engine, mut feeds, _commands) = lifecycle_engine(true);
    engine.register_capture_consumer(7).unwrap();
    owner_settled(&engine);
    drop(take_capture_feed(&mut feeds).unwrap());
    engine.unregister_capture_consumer(7).unwrap();
    owner_settled(&engine);
    engine.register_capture_consumer(8).unwrap();
    owner_settled(&engine);
    assert_eq!(
        OPENS_ATTEMPTED.load(Ordering::SeqCst),
        2,
        "second period attempts input"
    );
    engine.register_capture_consumer(9).unwrap();
    owner_settled(&engine);
    assert_eq!(
        OPENS_ATTEMPTED.load(Ordering::SeqCst),
        2,
        "same period never retries refusal"
    );
    let events = engine.drain_engine_events();
    assert_eq!(events.len(), 1, "one input refusal event");
    assert!(matches!(
        events[0],
        EngineEvent::StreamError {
            side: StreamSide::Input,
            ..
        }
    ));
    assert!(engine.drain_engine_events().is_empty());
    assert_eq!(engine.input_latency_frames(), 0);
    assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 0);
    engine.unregister_capture_consumer(8).unwrap();
    engine.unregister_capture_consumer(9).unwrap();
    engine.register_capture_consumer(10).unwrap();
    owner_settled(&engine);
    assert_eq!(
        OPENS_ATTEMPTED.load(Ordering::SeqCst),
        3,
        "later period gets a new attempt"
    );
    assert!(take_capture_feed(&mut feeds).is_some());
    assert!(engine.drain_engine_events().is_empty());
}

#[test]
fn reopened_capture_keeps_the_matching_retrospective_control() {
    let _opens = counted_opens();
    let (mut engine, mut feeds, _commands) = lifecycle_engine(false);
    engine.register_capture_consumer(7).unwrap();
    owner_settled(&engine);
    drop(take_capture_feed(&mut feeds).unwrap());
    engine.unregister_capture_consumer(7).unwrap();
    owner_settled(&engine);
    engine.arm_retrospective_capture(9, 2);
    engine.audio_thread.request_capture_open();
    owner_settled(&engine);
    assert_eq!(OPENS_ATTEMPTED.load(Ordering::SeqCst), 2);
    assert!(engine.retrospective.retained_samples() > 0);
    engine.register_capture_consumer(8).unwrap();
    engine.unregister_capture_consumer(8).unwrap();
    owner_settled(&engine);
    assert_eq!(
        INPUT_DROPS.load(Ordering::SeqCst),
        1,
        "armed retrospective holds reopened input"
    );
    drop(engine);
    assert_eq!(
        INPUT_DROPS.load(Ordering::SeqCst),
        2,
        "engine retirement drops remaining input"
    );
    assert_eq!(OUTPUT_DROPS.load(Ordering::SeqCst), 1);
}
