use super::*;

/// The input tap's ceiling is enforced where the caller hears it. The
/// callback refuses on the same two conditions, but all it can do is count
/// the refusal: past that point a consumer that was never registered is
/// indistinguishable from one whose input happens to be silent.
#[test]
fn a_capture_consumer_past_the_reserve_or_already_on_the_bus_refuses_before_the_ring() {
    let (mut engine, command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(16).unwrap();

    for id in 0..CRUMBS_CAPTURE_RESERVE {
        engine
            .register_capture_consumer(id)
            .expect("the reserve admits this one");
    }
    let admitted = command_rx.slots();

    let full = engine
        .register_capture_consumer(CRUMBS_CAPTURE_RESERVE)
        .expect_err("the bus is full");
    let duplicate = engine
        .register_capture_consumer(0)
        .expect_err("the bus already holds this id");

    assert_eq!(full, CommandError::CaptureBusFull);
    assert_eq!(
        duplicate,
        CommandError::CaptureConsumerRegistered { plugin_id: 0 }
    );
    assert_eq!(
        command_rx.slots(),
        admitted,
        "a refused registration must not cross the ring"
    );
}

#[test]
fn unregistering_a_capture_consumer_frees_the_ledger_slot_it_held() {
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(16).unwrap();

    for id in 0..CRUMBS_CAPTURE_RESERVE {
        engine
            .register_capture_consumer(id)
            .expect("the reserve admits this one");
    }
    engine
        .unregister_capture_consumer(0)
        .expect("an id on the bus comes off it");
    engine
        .register_capture_consumer(CRUMBS_CAPTURE_RESERVE)
        .expect("the freed slot takes the next consumer");

    let mut sent = Vec::new();
    while let Ok(command) = command_rx.pop() {
        match command {
            GraphCommand::RegisterCaptureConsumer(id) => sent.push((true, id)),
            GraphCommand::UnregisterCaptureConsumer(id) => sent.push((false, id)),
            _ => panic!("the bus methods push nothing else onto the ring"),
        }
    }

    // In order and complete: the callback keeps its own bus by replaying
    // exactly this sequence, so a ledger that agreed only on counts would
    // still leave the two holding different ids.
    let mut expected: Vec<(bool, usize)> =
        (0..CRUMBS_CAPTURE_RESERVE).map(|id| (true, id)).collect();
    expected.push((false, 0));
    expected.push((true, CRUMBS_CAPTURE_RESERVE));
    assert_eq!(sent, expected);
}

/// Removing a plugin takes it off the bus on the callback, so the ledger
/// that guards the bus has to let it go too. A ledger that did not would
/// refuse the id for the life of the session, on behalf of a consumer the
/// callback stopped feeding the moment the removal drained.
#[test]
fn removing_a_plugin_frees_the_capture_ledger_slot_its_consumer_held() {
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(16).unwrap();

    engine
        .register_capture_consumer(7)
        .expect("an empty bus takes the first consumer");
    engine.remove_plugin(7).expect("the plugin comes off");
    engine
        .register_capture_consumer(7)
        .expect("the removal freed the id, so it registers again");

    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::RegisterCaptureConsumer(7))
    ));
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::RemovePlugin(7))
    ));
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::RegisterCaptureConsumer(7))
    ));
}

/// A consumer registering is what opens the input device, so the arrival
/// of one has to reach the owner thread. A registration this handle
/// refuses must not: the callback will never feed that consumer, and an
/// engine that opened a microphone for it would raise the macOS
/// permission prompt — and renegotiate a Bluetooth headset's profile —
/// on behalf of a consumer that does not exist. The final accepted release
/// closes that period; a later registration prepares a fresh period.
#[test]
fn registering_a_capture_consumer_requests_the_capture_open() {
    let (mut engine, _command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(16).unwrap();
    let (audio_thread, owner_rx) = observed_audio_thread_handle();
    engine.audio_thread = audio_thread;

    engine
        .register_capture_consumer(7)
        .expect("an empty bus takes the first consumer");

    assert!(matches!(owner_rx.try_recv(), Ok(OwnerCommand::OpenCapture)));
    assert!(
        owner_rx.try_recv().is_err(),
        "one registration asks exactly once"
    );

    engine
        .unregister_capture_consumer(7)
        .expect("the consumer comes off the bus");

    assert!(matches!(
        owner_rx.try_recv(),
        Ok(OwnerCommand::CloseCapture)
    ));

    engine
        .register_capture_consumer(7)
        .expect("the release freed the id");
    assert!(matches!(
        owner_rx.try_recv(),
        Ok(OwnerCommand::PrepareCapture(_))
    ));
    assert!(matches!(owner_rx.try_recv(), Ok(OwnerCommand::OpenCapture)));

    engine
        .register_capture_consumer(7)
        .expect_err("an id already on the bus is refused");

    assert!(
        owner_rx.try_recv().is_err(),
        "a refused registration asks for no input device"
    );
}

#[test]
fn only_the_last_accepted_capture_release_closes_input() {
    let (mut engine, mut commands, _retired) = engine_handle_for_command_capture(16).unwrap();
    let (audio_thread, owner) = observed_audio_thread_handle();
    engine.audio_thread = audio_thread;
    engine.register_capture_consumer(7).unwrap();
    engine.register_capture_consumer(8).unwrap();
    assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
    assert!(
        owner.try_recv().is_err(),
        "second consumer shares the input"
    );
    engine.unregister_capture_consumer(7).unwrap();
    engine.unregister_capture_consumer(7).unwrap();
    assert!(
        owner.try_recv().is_err(),
        "partial and duplicate release do not close"
    );
    while engine
        .push(GraphCommand::AddTrack(TimelineTrack::new(99)))
        .is_ok()
    {}
    engine
        .unregister_capture_consumer(8)
        .expect_err("full graph ring refuses release");
    assert!(
        owner.try_recv().is_err(),
        "refused release keeps input alive"
    );
    while commands.pop().is_ok() {}
    engine.push(GraphCommand::RemovePlugin(8)).unwrap();
    assert!(
        matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)),
        "Crumbs destroy uses RemovePlugin"
    );
    assert!(owner.try_recv().is_err());
    engine.push(GraphCommand::RemovePlugin(8)).unwrap();
    assert!(
        owner.try_recv().is_err(),
        "duplicate removal cannot close twice"
    );
}

/// Arming retrospective capture must open the input even when no record
/// consumer is on the bus: otherwise the capture callback never runs and
/// pre-record audio never reaches the ring.
#[test]
fn arming_retrospective_capture_opens_input_without_a_capture_consumer() {
    let (mut engine, _command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(16).unwrap();
    let (audio_thread, owner_rx) = observed_audio_thread_handle();
    engine.audio_thread = audio_thread;

    assert!(
        engine.capture_consumers.is_empty(),
        "this arm must not depend on a registered capture consumer"
    );

    engine.arm_retrospective_capture(3, 2);

    assert_eq!(engine.retrospective_capture_target(), Some(3));
    assert!(matches!(owner_rx.try_recv(), Ok(OwnerCommand::OpenCapture)));
    assert!(
        engine.capture_consumers.is_empty(),
        "arming must not invent a capture consumer"
    );
    assert!(
        owner_rx.try_recv().is_err(),
        "one successful arm asks exactly once"
    );
}

#[test]
fn arm_only_disarm_closes_capture_and_reopens_a_fresh_period() {
    let (mut engine, _commands, _retired) = engine_handle_for_command_capture(16).unwrap();
    let (audio_thread, owner) = observed_audio_thread_handle();
    engine.audio_thread = audio_thread;
    engine.arm_retrospective_capture(3, 2);
    assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
    engine.input_latency_frames.store(512, Ordering::Relaxed);

    engine.disarm_retrospective_capture();

    assert!(matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)));
    assert_eq!(engine.retrospective_capture_target(), None);
    assert_eq!(engine.input_latency_frames(), 0);
    engine.disarm_retrospective_capture();
    assert!(
        owner.try_recv().is_err(),
        "duplicate disarm cannot close twice"
    );

    engine.arm_retrospective_capture(4, 1);
    assert!(matches!(
        owner.try_recv(),
        Ok(OwnerCommand::PrepareCapture(_))
    ));
    assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
    assert_eq!(engine.retrospective_capture_target(), Some(4));
    assert!(owner.try_recv().is_err());
}

#[test]
fn arm_then_take_disarm_keeps_capture_until_the_take_releases() {
    let (mut engine, _commands, _retired) = engine_handle_for_command_capture(16).unwrap();
    let (audio_thread, owner) = observed_audio_thread_handle();
    engine.audio_thread = audio_thread;
    engine.arm_retrospective_capture(3, 2);
    assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
    engine.register_capture_consumer(7).unwrap();
    assert!(owner.try_recv().is_err(), "the take shares the armed input");
    engine.input_latency_frames.store(512, Ordering::Relaxed);

    engine.disarm_retrospective_capture();

    assert!(owner.try_recv().is_err(), "disarm must not cut the take");
    assert_eq!(engine.input_latency_frames(), 512);
    engine.unregister_capture_consumer(7).unwrap();
    assert!(matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)));
    assert_eq!(engine.input_latency_frames(), 0);
    assert!(owner.try_recv().is_err());
}

#[test]
fn take_then_arm_release_keeps_capture_until_the_arm_disarms() {
    let (mut engine, _commands, _retired) = engine_handle_for_command_capture(16).unwrap();
    let (audio_thread, owner) = observed_audio_thread_handle();
    engine.audio_thread = audio_thread;
    engine.register_capture_consumer(7).unwrap();
    assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
    engine.arm_retrospective_capture(3, 2);
    assert!(
        owner.try_recv().is_err(),
        "arm must not replace the take's input"
    );
    engine.input_latency_frames.store(512, Ordering::Relaxed);
    engine.unregister_capture_consumer(7).unwrap();
    assert!(
        owner.try_recv().is_err(),
        "the arm independently holds capture"
    );
    assert_eq!(engine.input_latency_frames(), 512);

    engine.disarm_retrospective_capture();

    assert!(matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)));
    assert_eq!(engine.input_latency_frames(), 0);
    assert!(owner.try_recv().is_err());
}

#[test]
fn repeated_and_refused_retrospective_arms_hold_only_one_capture_period() {
    let (mut engine, _commands, _retired) = engine_handle_for_command_capture(16).unwrap();
    let (audio_thread, owner) = observed_audio_thread_handle();
    engine.audio_thread = audio_thread;
    engine.arm_retrospective_capture(0, 2);
    assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
    for track_id in 1..16 {
        engine.arm_retrospective_capture(track_id, 2);
    }
    assert!(
        engine.retrospective_capture_target().unwrap() < 15,
        "an undrained ring eventually refuses a replacement arm"
    );
    assert!(
        owner.try_recv().is_err(),
        "rearms never replace the live input"
    );

    engine.disarm_retrospective_capture();

    assert!(matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)));
    assert_eq!(engine.retrospective_capture_target(), None);
    engine.disarm_retrospective_capture();
    assert!(
        owner.try_recv().is_err(),
        "one successful arm period releases once"
    );
}

#[test]
fn invalid_retrospective_arm_releases_only_its_previous_holder() {
    for take_active in [false, true] {
        let (mut engine, _commands, _retired) = engine_handle_for_command_capture(16).unwrap();
        let (audio_thread, owner) = observed_audio_thread_handle();
        engine.audio_thread = audio_thread;
        engine.arm_retrospective_capture(3, 2);
        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::OpenCapture)));
        if take_active {
            engine.register_capture_consumer(7).unwrap();
        }

        engine.arm_retrospective_capture(4, 0);

        assert_eq!(engine.retrospective_capture_target(), None);
        if take_active {
            assert!(owner.try_recv().is_err(), "invalid arm cannot cut a take");
            engine.unregister_capture_consumer(7).unwrap();
        }
        assert!(matches!(owner.try_recv(), Ok(OwnerCommand::CloseCapture)));
        assert!(owner.try_recv().is_err());
    }
}

/// A failed arm (zero channels) leaves the ring disarmed and must not
/// open the input on behalf of a target that was never installed.
#[test]
fn a_failed_retrospective_capture_arm_asks_the_owner_thread_for_nothing() {
    let (mut engine, _command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(16).unwrap();
    let (audio_thread, owner_rx) = observed_audio_thread_handle();
    engine.audio_thread = audio_thread;

    engine.arm_retrospective_capture(3, 0);

    assert_eq!(engine.retrospective_capture_target(), None);
    assert!(
        owner_rx.try_recv().is_err(),
        "a refused arm asks for no input device"
    );
}

/// The owner thread hears about a registration only once the command has
/// actually crossed the ring. A refused push leaves the callback with no
/// consumer to feed, so an engine that asked anyway would raise the macOS
/// permission prompt — and renegotiate a Bluetooth headset's profile —
/// on behalf of a consumer that does not exist, and the ledger would hold
/// an id the callback was never handed. Mutation: move
/// `request_capture_open` ahead of the `command_tx.push` in
/// [`EngineHandle::push`] — the owner receiver below then carries an
/// `OpenCapture`.
#[test]
fn a_register_the_ring_refuses_asks_the_owner_thread_for_nothing() {
    let (mut engine, _command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(4).unwrap();
    let (audio_thread, owner_rx) = observed_audio_thread_handle();
    engine.audio_thread = audio_thread;

    // Ordinary commands, so the ring is the only ceiling this reaches:
    // `AddTrack` spends no effect-table slot and touches no capture
    // ledger.
    let mut filled = 0usize;
    while engine
        .push(GraphCommand::AddTrack(TimelineTrack::new(filled)))
        .is_ok()
    {
        filled += 1;
    }

    engine
        .register_capture_consumer(7)
        .expect_err("a full command ring refuses the registration");

    assert!(
        owner_rx.try_recv().is_err(),
        "a registration the ring refused asks for no input device"
    );
    assert!(
        !engine.capture_consumers.contains(&7),
        "a registration the ring refused leaves the ledger holding nothing"
    );
}

/// The reserve is a running capacity, not a lifetime budget: a session
/// that opens and closes recorders one at a time must keep working.
#[test]
fn the_capture_reserve_survives_a_full_cycle_of_removals() {
    let (mut engine, _command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(64).unwrap();

    for id in 0..=CRUMBS_CAPTURE_RESERVE {
        engine
            .register_capture_consumer(id)
            .unwrap_or_else(|error| panic!("consumer {id} should register: {error}"));
        engine
            .remove_plugin(id)
            .unwrap_or_else(|error| panic!("plugin {id} should be removable: {error}"));
    }
}

/// A batch is the second door onto the bus. Consumers that entered through
/// it must occupy ledger slots, or the typed path hands out a third
/// registration the callback silently refuses.
#[test]
fn consumers_registered_by_a_batch_fill_the_capture_ledger_the_typed_path_reads() {
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(64).unwrap();

    engine
        .send_graph_batch(
            (0..CRUMBS_CAPTURE_RESERVE)
                .map(GraphCommand::RegisterCaptureConsumer)
                .collect(),
        )
        .expect("a batch that exactly fills the reserve is admitted");
    while command_rx.pop().is_ok() {}

    let refusal = engine
        .register_capture_consumer(CRUMBS_CAPTURE_RESERVE)
        .expect_err("the batch took every slot, so the typed path has none");

    assert_eq!(refusal, CommandError::CaptureBusFull);
    assert_eq!(
        command_rx.slots(),
        0,
        "a refused registration must not cross the ring"
    );
}

/// The batch is refused whole, before the ring is provisioned: a batch
/// applied halfway would leave the callback holding consumers the ledger
/// never counted.
#[test]
fn a_batch_that_overruns_the_capture_reserve_is_refused_before_the_ring() {
    let (mut engine, command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(64).unwrap();
    let untouched = command_rx.slots();

    let overrun = engine
        .send_graph_batch(
            (0..=CRUMBS_CAPTURE_RESERVE)
                .map(GraphCommand::RegisterCaptureConsumer)
                .collect(),
        )
        .expect_err("one registration past the reserve refuses the batch");
    assert!(
        matches!(
            &overrun,
            GraphBatchError::Refused(CommandError::CaptureBusFull)
        ),
        "{overrun:?}"
    );

    let duplicate = engine
        .send_graph_batch(vec![
            GraphCommand::RegisterCaptureConsumer(4),
            GraphCommand::RegisterCaptureConsumer(4),
        ])
        .expect_err("a batch may not register one id twice");
    assert!(
        matches!(
            &duplicate,
            GraphBatchError::Refused(CommandError::CaptureConsumerRegistered { plugin_id: 4 })
        ),
        "{duplicate:?}"
    );

    assert_eq!(
        command_rx.slots(),
        untouched,
        "a refused batch puts nothing on the ring, not even its fence"
    );
}

#[test]
fn a_batch_unregistration_frees_the_capture_ledger_slot_it_held() {
    let (mut engine, _command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(64).unwrap();

    engine
        .send_graph_batch(
            (0..CRUMBS_CAPTURE_RESERVE)
                .map(GraphCommand::RegisterCaptureConsumer)
                .collect(),
        )
        .expect("a batch that exactly fills the reserve is admitted");
    engine
        .send_graph_batch(vec![GraphCommand::UnregisterCaptureConsumer(0)])
        .expect("an unregistration is always admitted");

    engine
        .register_capture_consumer(CRUMBS_CAPTURE_RESERVE)
        .expect("the freed slot takes the next consumer");
}
