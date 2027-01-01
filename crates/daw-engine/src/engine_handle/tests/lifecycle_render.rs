use super::support::OverwritingPlugin;

use super::*;

#[test]
fn native_grinder_model_engine_identity_is_unique_for_actual_handle_recreation() {
    let (first, _, _) = engine_handle_for_command_capture(8).unwrap();
    let id = first.instance_id();
    drop(first);
    let (next, _, _) = engine_handle_for_command_capture(8).unwrap();
    assert!(next.instance_id() > id);
    let exhausted = std::sync::atomic::AtomicU64::new(u64::MAX);
    assert!(matches!(
        reserve_engine_instance_id(&exhausted),
        Err(EngineStartError::IdentityExhausted)
    ));
    assert_eq!(
        exhausted.load(std::sync::atomic::Ordering::Relaxed),
        u64::MAX
    );
}

#[test]
fn read_master_pcm_pops_matched_planar_frames_and_never_skews_channels() {
    let (mut handle, _, _) = engine_handle_for_command_capture(8).unwrap();
    let (mut left_tx, left_rx) = RingBuffer::new(16);
    let (mut right_tx, right_rx) = RingBuffer::new(16);
    handle.master_pcm_left_rx = left_rx;
    handle.master_pcm_right_rx = right_rx;

    left_tx.push_entire_slice(&[0.25, 0.5, 0.75]).unwrap();
    right_tx.push_entire_slice(&[-0.25, -0.5]).unwrap();

    let mut left = [0.0f32; 4];
    let mut right = [0.0f32; 4];
    let frames = handle.read_master_pcm(&mut left, &mut right);
    assert_eq!(frames, 2);
    assert_eq!(&left[..2], &[0.25, 0.5]);
    assert_eq!(&right[..2], &[-0.25, -0.5]);

    // Left holds one unpaired sample; neither channel advances without the other.
    assert_eq!(handle.read_master_pcm(&mut left, &mut right), 0);

    right_tx.push_entire_slice(&[-0.75]).unwrap();
    left_tx.push_entire_slice(&[1.0, 2.0]).unwrap();
    right_tx.push_entire_slice(&[-1.0, -2.0]).unwrap();

    // Output slice length (2) bounds a ring backlog of 3 frames on both channels.
    let short_frames = handle.read_master_pcm(&mut left[..2], &mut right[..2]);
    assert_eq!(short_frames, 2);
    assert_eq!(left[..2], [0.75, 1.0]);
    assert_eq!(right[..2], [-0.75, -1.0]);
    assert_eq!(handle.master_pcm_left_rx.slots(), 1);
    assert_eq!(handle.master_pcm_right_rx.slots(), 1);
}

#[test]
fn clear_master_pcm_drains_asymmetric_and_multichunk_backlog_for_clean_alignment() {
    let (mut handle, _, _) = engine_handle_for_command_capture(8).unwrap();
    let (mut left_tx, left_rx) = RingBuffer::new(32_000);
    let (mut right_tx, right_rx) = RingBuffer::new(32_000);
    handle.master_pcm_left_rx = left_rx;
    handle.master_pcm_right_rx = right_rx;

    // Empty rings are a no-op.
    handle.clear_master_pcm();
    assert_eq!(handle.master_pcm_left_rx.slots(), 0);
    assert_eq!(handle.master_pcm_right_rx.slots(), 0);

    // (a) Equal multichunk backlog (> one 4_096 chunk) drains both rings to 0.
    let left_backlog = vec![0.5f32; 9_000];
    let right_backlog = vec![-0.5f32; 9_000];
    left_tx.push_entire_slice(&left_backlog).unwrap();
    right_tx.push_entire_slice(&right_backlog).unwrap();

    handle.clear_master_pcm();
    assert_eq!(handle.master_pcm_left_rx.slots(), 0);
    assert_eq!(handle.master_pcm_right_rx.slots(), 0);

    // (b) Producer preempted mid-chunk: 8_000 equal frames pushed, then only the
    // left half of the next 512 frames before clear_master_pcm runs.
    let mut next_value = 0.0f32;
    for _ in 0..8_000 {
        left_tx.push(next_value).unwrap();
        right_tx.push(-next_value).unwrap();
        next_value += 1.0;
    }
    for _ in 0..512 {
        left_tx.push(next_value).unwrap();
        next_value += 1.0;
    }
    assert_eq!(handle.master_pcm_left_rx.slots(), 8_512);
    assert_eq!(handle.master_pcm_right_rx.slots(), 8_000);

    handle.clear_master_pcm();

    // Equal pops advanced both consumers by 8_000: the 512 left-only frames of
    // global IDs 8_000..8_511 remain in L, paired by R once its half lands.
    assert_eq!(handle.master_pcm_left_rx.slots(), 512);
    assert_eq!(handle.master_pcm_right_rx.slots(), 0);

    // Producer completes R's half of IDs 8_000..8_511 with matching values and
    // then pushes the next 4_096 equal frames to both channels.
    let mut late_right_value = 8_000.0f32;
    for _ in 0..512 {
        right_tx.push(-late_right_value).unwrap();
        late_right_value += 1.0;
    }
    for _ in 0..4_096 {
        left_tx.push(next_value).unwrap();
        right_tx.push(-next_value).unwrap();
        next_value += 1.0;
    }

    // Every returned pair must be the same global frame (L = v, R = -v with
    // consecutive values differing by 1.0, so even a 1-frame skew fails).
    let total_expected = 512 + 4_096;
    let mut left_out = [0.0f32; 1_000];
    let mut right_out = [0.0f32; 1_000];
    let mut expected_value = 8_000.0f32;
    let mut total_read = 0usize;
    while total_read < total_expected {
        let frames = handle.read_master_pcm(&mut left_out, &mut right_out);
        assert!(frames > 0, "stalled PCM read after {total_read} frames");
        for index in 0..frames {
            assert_eq!(left_out[index], expected_value);
            assert_eq!(right_out[index], -expected_value);
            assert_eq!(left_out[index], -right_out[index]);
            expected_value += 1.0;
        }
        total_read += frames;
    }
    assert_eq!(total_read, total_expected);
    assert_eq!(expected_value, next_value);
    assert_eq!(handle.read_master_pcm(&mut left_out, &mut right_out), 0);
}

/// The bypass a user toggles on a natively hosted plugin has to reach the
/// audio thread to mean anything: the whole point is that the plugin keeps
/// its instance and its state while its audio passes it by.
#[test]
fn set_bypass_reaches_the_scheduler_and_leaves_the_block_untouched() {
    let (mut engine, command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(16).unwrap();
    let (retired_tx, _retired_rx) = RingBuffer::new(16);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);

    engine
        .add_plugin_with_id(42, Box::new(OverwritingPlugin))
        .expect("the plugin should reach the graph");
    engine
        .set_bypass(42, true)
        .expect("the bypass should reach the graph");
    scheduler.update_graph();

    let mut left = [0.5f32; 4];
    let mut right = [0.5f32; 4];
    scheduler.process_block(&mut left, &mut right, 4);
    assert_eq!(
        &left, &[0.5; 4],
        "a bypassed plugin must not process the block"
    );

    // And the toggle is a toggle: releasing bypass puts the same instance
    // back on the signal path without reloading it.
    engine
        .set_bypass(42, false)
        .expect("the bypass release should reach the graph");
    scheduler.update_graph();

    let mut left = [0.5f32; 4];
    let mut right = [0.5f32; 4];
    scheduler.process_block(&mut left, &mut right, 4);
    assert_eq!(&left, &[0.25; 4]);
}

#[test]
fn a_start_that_negotiates_its_period_is_the_only_attempt_made() {
    let requests = RefCell::new(Vec::new());

    let started = spawn_with_fallback(|force_default_buffer| {
        requests.borrow_mut().push(force_default_buffer);
        Ok::<&str, String>("engine on the negotiated period")
    });

    assert_eq!(started, Ok("engine on the negotiated period"));
    // One attempt, and it asked for the negotiated period: a retry here
    // would rebuild a stream that already runs.
    assert_eq!(*requests.borrow(), vec![false]);
}

#[test]
fn a_refused_period_is_retried_once_with_the_device_default() {
    let requests = RefCell::new(Vec::new());

    let started = spawn_with_fallback(|force_default_buffer| {
        requests.borrow_mut().push(force_default_buffer);
        if force_default_buffer {
            Ok("engine on the device default period")
        } else {
            Err("requested period unsupported".to_string())
        }
    });

    assert_eq!(started, Ok("engine on the device default period"));
    assert_eq!(*requests.borrow(), vec![false, true]);
}

#[test]
fn a_start_that_fails_both_ways_reports_both_failures() {
    let requests = RefCell::new(Vec::new());

    let started = spawn_with_fallback(|force_default_buffer| {
        requests.borrow_mut().push(force_default_buffer);
        Err::<(), String>(if force_default_buffer {
            "no output device available".to_string()
        } else {
            "requested period unsupported".to_string()
        })
    });

    // The first failure is the one that describes the request the user's
    // settings made; dropping it for the retry's message would leave the
    // rejected period invisible.
    assert_eq!(
        started,
        Err(DefaultPeriodRetryError {
            negotiated: "requested period unsupported".to_string(),
            default_period: "no output device available".to_string(),
        })
    );
    assert_eq!(
        started.unwrap_err().to_string(),
        concat!(
            "requested period unsupported (retrying with the device default ",
            "period also failed: no output device available)"
        )
    );
    assert_eq!(*requests.borrow(), vec![false, true]);
}

/// A caller pushing outside a batch onto a ring a batch nearly filled gets
/// the room it reserved: the loose pushes that follow all land. Mutation:
/// make `ensure_command_headroom` return `Ok(())` without provisioning, and
/// the second push is refused as `QueueFull`.
#[test]
fn command_headroom_makes_room_for_the_loose_pushes_that_follow() {
    let (mut engine, _command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(4).unwrap();
    for id in 0..3 {
        engine
            .remove_plugin(id)
            .expect("the ring has room for three");
    }

    engine
        .ensure_command_headroom(2)
        .expect("a ring with one slot left can swap in a larger one");

    engine.remove_plugin(10).expect("the first reserved slot");
    engine.remove_plugin(11).expect("the second reserved slot");
}

/// A fresh fixture starts rendering with no fault recorded — the same
/// baseline a freshly opened stream has — and `mark_render_stalled`
/// clears both, proving [`EngineHandle::is_rendering`] and
/// [`EngineHandle::output_stream_fault`] read the fixture's own slots
/// rather than some independent default. Mutation: have
/// `mark_render_stalled` skip storing the fault when one is given, and
/// this goes red on the second assertion.
#[test]
fn is_rendering_reads_the_flag_the_fixture_clears() {
    let (engine, _command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(64).unwrap();
    assert!(engine.is_rendering());
    assert_eq!(engine.output_stream_fault(), None);

    engine.mark_render_stalled(Some(StreamErrorKind::DeviceChanged));

    assert!(!engine.is_rendering());
    assert_eq!(
        engine.output_stream_fault(),
        Some(StreamErrorKind::DeviceChanged)
    );
}

#[test]
fn observe_render_recovery_notifies_only_on_stall_to_rendering_transitions() {
    let (engine, _command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(64).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let observer = move || {
        let _ = tx.send(());
    };

    assert!(engine.observe_render_recovery(observer.clone()));
    assert!(rx.try_recv().is_err());

    engine.mark_render_stalled(None);
    assert!(!engine.observe_render_recovery(observer));
    assert!(rx.try_recv().is_err());

    engine.mark_render_recovered();
    assert!(rx.try_recv().is_ok());
    assert!(rx.try_recv().is_err());

    engine.mark_render_recovered();
    assert!(rx.try_recv().is_err());

    engine.mark_render_stalled(None);
    engine.clear_render_recovery_observer();
    engine.mark_render_recovered();
    assert!(rx.try_recv().is_err());
}
