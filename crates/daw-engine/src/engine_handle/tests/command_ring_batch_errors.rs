use super::*;

/// A full-project sync can exceed any fixed ring, and splitting it would
/// surrender atomicity. Admission must provision instead of refusing: the
/// channel is reallocated control-side, the scheduler adopts the new ends
/// through the swap fence, and the whole batch — larger than the boot
/// ring — applies against an idle engine in one drain.
#[test]
fn a_batch_larger_than_the_command_ring_applies_whole_against_an_idle_engine() {
    let (mut engine, command_rx, retired_adoption_rx) =
        engine_handle_for_command_capture(256).unwrap();
    let (retired_tx, _old_retired_rx) = RingBuffer::new(257);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);

    // 150 add/remove pairs plus a survivor: 301 commands, over the 256
    // boot capacity, and every removal exercises the co-sized retirement
    // provisioning too.
    let mut ops = Vec::new();
    for id in 0..150usize {
        ops.push(GraphCommand::AddTrack(TimelineTrack::new(id)));
        ops.push(GraphCommand::RemoveTrack(id));
    }
    ops.push(GraphCommand::AddTrack(TimelineTrack::new(999)));
    assert!(ops.len() + 1 > 256);

    engine
        .send_graph_batch(ops)
        .expect("capacity must be provisioned, not refused");

    // The freshly provisioned retirement ring reached the reclaimer's
    // adoption channel before the swap was published.
    let mut new_retired_rx = retired_adoption_rx
        .try_recv()
        .expect("the swapped-in retirement ring");

    // One drain: swap fence, then the whole batch, atomically. The debug
    // allocator also rejects freeing the abandoned ring on the callback.
    #[cfg(debug_assertions)]
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    #[cfg(not(debug_assertions))]
    scheduler.update_graph();

    assert_eq!(scheduler.timeline().track_count(), 1);
    assert!(scheduler.timeline().track(999).is_some());

    // Everything the batch gave up crossed the new retirement ring: the
    // 150 removed tracks plus the swapped-out old command consumer.
    let retirements = std::thread::spawn(move || {
        let mut count = 0;
        while new_retired_rx.pop().is_ok() {
            count += 1;
        }
        count
    })
    .join()
    .expect("the retirement reclaimer must finish");
    assert_eq!(retirements, 151);
}

/// A batch sizes the ring to exactly itself and then fills it, so the next
/// single push onto that ring is refused however small it is. A caller with
/// a push of its own to make immediately afterwards — the graph apply, which
/// hands the engine every plugin loaded before it started — asks for the
/// slot up front, and the reservation is provisioned rather than pushed.
#[test]
fn a_batch_leaves_the_headroom_its_caller_reserved() {
    let boot_capacity = 256;
    let (mut engine, _command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(boot_capacity).unwrap();

    // Fence plus body is exactly the boot ring: without a reservation this
    // batch fits without provisioning and leaves nothing behind it.
    let ops: Vec<GraphCommand> = (0..255usize)
        .map(|id| GraphCommand::AddTrack(TimelineTrack::new(id)))
        .collect();
    assert_eq!(ops.len() + 1, boot_capacity);

    engine
        .send_graph_batch_with_headroom(ops, 1)
        .expect("capacity must be provisioned, not refused");

    assert!(
        engine.command_tx.slots() >= 1,
        "the caller's reserved slot must survive the batch, got {}",
        engine.command_tx.slots()
    );
}

/// The typed handle resolves effect type and parameter names to
/// fixed-size addresses before anything crosses the ring: a command
/// carrying a `String` would have its allocation freed on the audio
/// thread when consumed (ADR 0020). An unknown name refuses here, where
/// it can be reported, instead of being counted on the callback after
/// the fact — the replacement for the unsupported-type and unmapped-name
/// counters that path used to feed.
#[test]
fn unknown_effect_types_and_parameter_names_refuse_control_side() {
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(16).unwrap();

    assert!(engine.add_effect(7, "not-a-real-effect").is_err());
    assert!(engine.set_effect_param(7, "not_a_real_param", 1.0).is_err());
    assert!(
        command_rx.pop().is_err(),
        "a refused name must not cross the ring"
    );

    // The known names still do — carrying the instance the control side
    // built, for the scheduler to install rather than construct.
    engine
        .add_effect(7, "knead")
        .expect("knead is a built-in type");
    engine
        .set_effect_param(7, "shift_semitones", 3.0)
        .expect("shift_semitones is a knead parameter");
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::AddEffect(id, PluginCore::Knead(_), None)) if id == 7
    ));
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::SetParam(id, DeviceParam::ShiftSemitones, value))
            if id == 7 && value == 3.0
    ));
}

/// A built-in that sounds notes is refused control-side, before anything
/// crosses the ring: the master insert chain [`EngineHandle::add_effect`]
/// registers onto is effects-only, and an instrument body under its
/// dry-line contract would shift the chain signal by its declared
/// latency on every bypass toggle. The refused registration touches
/// neither the ring nor the ledger, and a plain built-in still lands.
#[test]
fn add_effect_refuses_a_built_in_that_sounds_notes() {
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(16).unwrap();

    let before = engine.registered_effect_count();
    let error = engine
        .add_effect(7, "fermenter")
        .expect_err("a note-sink built-in must not register on the master chain");
    assert_eq!(error, CommandError::NoteSinkOnMasterChain("fermenter"));
    assert!(
        error.to_string().contains("master insert chain"),
        "the error must name why the built-in was refused, got: {error}"
    );
    assert_eq!(
        engine.registered_effect_count(),
        before,
        "a refused registration must not touch the ledger"
    );
    assert!(
        command_rx.pop().is_err(),
        "a refused built-in must not cross the ring"
    );

    engine
        .add_effect(7, "knead")
        .expect("knead does not sound notes and still registers");
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::AddEffect(id, PluginCore::Knead(_), None)) if id == 7
    ));
}

/// The text each command refusal carries to a host, pinned exactly:
/// renderer code and specs match several of these prefixes.
#[test]
fn command_errors_print_their_messages() {
    let cases = [
        (
            CommandError::QueueFull,
            "Audio command queue full".to_string(),
        ),
        (
            CommandError::EffectTableFull,
            format!(
                "effect-table-full: the engine already holds its maximum of \
                 {EFFECT_TABLE_CAPACITY} native devices and plugins"
            ),
        ),
        (
            CommandError::CaptureBusFull,
            format!(
                "capture-bus-full: the engine's captured input already feeds its maximum \
                 of {CRUMBS_CAPTURE_RESERVE} consumers"
            ),
        ),
        (
            CommandError::CaptureConsumerRegistered { plugin_id: 42 },
            "capture-consumer-registered: plugin 42 already receives the engine's captured \
             input"
                .to_string(),
        ),
        (
            CommandError::ReclaimerGone,
            "engine-not-running: the retirement reclaimer is gone".to_string(),
        ),
        (
            CommandError::ChannelSwapStalled,
            "command-queue-full: the engine did not drain its command ring while a channel \
             swap waited"
                .to_string(),
        ),
        (
            CommandError::UnknownEffectType("wobble".to_string()),
            "unknown built-in effect type 'wobble'".to_string(),
        ),
        (
            CommandError::NoteSinkOnMasterChain("fermenter"),
            "built-in 'fermenter' sounds notes and belongs on a track chain, not the master \
             insert chain"
                .to_string(),
        ),
        (
            CommandError::UnknownParameter("wobble".to_string()),
            "unknown built-in parameter 'wobble'".to_string(),
        ),
        (
            CommandError::Builtin(
                daw_dsp::toaster::transient::TransientShaperError::InvalidSampleRate,
            ),
            "Transient Shaper requires a positive finite sample rate".to_string(),
        ),
    ];
    for (error, message) in cases {
        assert_eq!(error.to_string(), message);
    }
    assert_eq!(
        EngineStartError::IdentityExhausted.to_string(),
        "Native engine instance identity exhausted"
    );
    assert_eq!(
        EngineStartError::from(crate::AudioThreadError::StartupTimedOut).to_string(),
        "Timed out waiting for audio stream startup"
    );
}

/// The wire names reach the variant that names them, so a caller reading
/// the refusal sees the name it sent.
#[test]
fn unknown_wire_names_are_refused_with_the_name_sent() {
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(16).unwrap();

    assert_eq!(
        engine.add_effect(1, "wobble"),
        Err(CommandError::UnknownEffectType("wobble".to_string()))
    );
    assert_eq!(
        engine.set_effect_param(1, "wobble", 0.5),
        Err(CommandError::UnknownParameter("wobble".to_string()))
    );
    assert!(command_rx.pop().is_err(), "a refused name crosses nothing");
}
